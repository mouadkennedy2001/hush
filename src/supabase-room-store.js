import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createAdminClient } from '@supabase/server/core';

const BUCKET = 'hush-room-files';
const ENVELOPE_MAGIC = Buffer.from('HUSH1');
const ROOM_CODE_PATTERN = /^[A-Z0-9]{4,12}$/;
const SEGMENT_PATTERN = /^[a-zA-Z0-9._-]+$/;

function throwSupabaseError(operation, error) {
  if (!error) return;
  if (error.code === 'PGRST205') {
    throw new Error(
      `Supabase schema is not installed or its schema cache is stale. Apply supabase/migrations/20261231000000_hush_room_storage.sql in the Supabase SQL Editor, then restart Hush. Original error: ${error.message}`,
      { cause: error }
    );
  }
  throw new Error(`Supabase ${operation} failed: ${error.message}`, { cause: error });
}

async function loadAllRows(client, table, columns, operation, filters = []) {
  const rows = [];
  for (let offset = 0; ; offset += 1000) {
    let query = client.from(table).select(columns);
    for (const [column, value] of filters) query = query.eq(column, value);
    const { data, error } = await query.range(offset, offset + 999);
    throwSupabaseError(operation, error);
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) return rows;
  }
}

function safeObjectPath(code, relativePath) {
  const segments = String(relativePath).split('/');
  if (!ROOM_CODE_PATTERN.test(code)
    || !segments.length
    || segments.some((segment) => !segment || segment === '.' || segment === '..' || !SEGMENT_PATTERN.test(segment))) {
    throw new Error('Invalid room file path');
  }
  return `${code}/${segments.join('/')}`;
}

function encryptFile(plaintext, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([ENVELOPE_MAGIC, iv, cipher.getAuthTag(), ciphertext]);
}

function decryptFile(envelope, key) {
  if (envelope.length < ENVELOPE_MAGIC.length + 12 + 16
    || !envelope.subarray(0, ENVELOPE_MAGIC.length).equals(ENVELOPE_MAGIC)) {
    throw new Error('Invalid encrypted room file');
  }
  const ivStart = ENVELOPE_MAGIC.length;
  const tagStart = ivStart + 12;
  const dataStart = tagStart + 16;
  const decipher = createDecipheriv('aes-256-gcm', key, envelope.subarray(ivStart, tagStart));
  decipher.setAuthTag(envelope.subarray(tagStart, dataStart));
  return Buffer.concat([decipher.update(envelope.subarray(dataStart)), decipher.final()]);
}

function addReferencedUrl(references, code, value) {
  if (typeof value !== 'string') return;
  const prefix = `/uploads/${code}/`;
  if (!value.startsWith(prefix)) return;
  const relativePath = value.slice(prefix.length);
  try { references.add(safeObjectPath(code, relativePath)); } catch { /* malformed references are ignored */ }
}

function collectRoomReferences(code, room) {
  const references = new Set();
  for (const message of Array.isArray(room?.messages) ? room.messages : []) {
    addReferencedUrl(references, code, message?.attachment?.url);
  }
  for (const sound of Array.isArray(room?.customSounds) ? room.customSounds : []) {
    addReferencedUrl(references, code, sound?.url);
    addReferencedUrl(references, code, sound?.imageUrl);
  }
  return references;
}

export class SupabaseRoomStore {
  constructor({ client, encryptionKey } = {}) {
    if (!client) throw new Error('SupabaseRoomStore requires an admin client');
    const key = Buffer.isBuffer(encryptionKey) ? encryptionKey : Buffer.from(String(encryptionKey ?? ''), 'base64');
    if (key.length !== 32) throw new Error('HUSH_FILE_ENCRYPTION_KEY must be a base64-encoded 32-byte key');
    this.client = client;
    this.encryptionKey = key;
  }

  async init() {
    const checks = [
      ['hush_room_state', 'code'],
      ['hush_room_messages', 'code'],
      ['hush_room_files', 'object_path']
    ];
    for (const [table, column] of checks) {
      const { error } = await this.client.from(table).select(column).limit(1);
      throwSupabaseError(`schema check (${table})`, error);
    }
    const { error } = await this.client.storage.getBucket(BUCKET);
    throwSupabaseError(`bucket check (${BUCKET})`, error);
  }

  async loadRoom(code) {
    const { data, error } = await this.client
      .from('hush_room_state')
      .select('data')
      .eq('code', code)
      .maybeSingle();
    throwSupabaseError('load room state', error);
    if (!data) return null;

    const messages = await loadAllRows(
      this.client,
      'hush_room_messages',
      'data,seq',
      'load room messages',
      [['code', code]]
    );
    messages.sort((a, b) => Number(a.seq) - Number(b.seq));
    return {
      meta: data.data && typeof data.data === 'object' ? data.data : {},
      messages: messages.map((row) => row.data).filter(Boolean)
    };
  }

  async saveRoom(code, meta, messages) {
    const { error } = await this.client
      .from('hush_room_state')
      .upsert({
        code,
        data: meta ?? {},
        protected: meta?.protected === true,
        updated_at: new Date().toISOString()
      });
    throwSupabaseError('save room state', error);

    const rows = (Array.isArray(messages) ? messages : []).map((message, index) => ({
      code,
      id: String(message?.id ?? `msg-${index}`),
      data: message,
      created_at: Number.isFinite(message?.createdAt) ? Number(message.createdAt) : 0
    }));

    // Replace the message snapshot for this room. This is safe because
    // RoomManager serializes writes per room via saveChain.
    const { error: deleteError } = await this.client
      .from('hush_room_messages')
      .delete()
      .eq('code', code);
    throwSupabaseError('clear room messages', deleteError);

    for (let index = 0; index < rows.length; index += 500) {
      const chunk = rows.slice(index, index + 500);
      if (!chunk.length) continue;
      const { error: insertError } = await this.client
        .from('hush_room_messages')
        .insert(chunk);
      throwSupabaseError('save room messages', insertError);
    }

    await this.#markReferencedFiles(collectRoomReferences(code, { ...(meta || {}), messages }));
  }

  async deleteRoom(code) {
    const { error: messageError } = await this.client
      .from('hush_room_messages')
      .delete()
      .eq('code', code);
    throwSupabaseError('delete room messages', messageError);

    const { error } = await this.client
      .from('hush_room_state')
      .delete()
      .eq('code', code);
    throwSupabaseError('delete room state', error);
  }

  async listRoomMetas() {
    return loadAllRows(this.client, 'hush_room_state', 'code,data,updated_at', 'list room state');
  }

  async #markReferencedFiles(references) {
    const paths = [...references];
    for (let index = 0; index < paths.length; index += 100) {
      const { error } = await this.client.from('hush_room_files')
        .update({ orphaned_at: null })
        .in('object_path', paths.slice(index, index + 100));
      throwSupabaseError('mark referenced room files', error);
    }
  }

  async uploadFile(code, relativePath, localPath, contentType) {
    const objectPath = safeObjectPath(code, relativePath);
    const plaintext = await readFile(localPath);
    const encrypted = encryptFile(plaintext, this.encryptionKey);
    const { error: uploadError } = await this.client.storage
      .from(BUCKET)
      .upload(objectPath, encrypted, { contentType: 'application/octet-stream', upsert: true });
    throwSupabaseError('upload encrypted room file', uploadError);

    const { error: metadataError } = await this.client
      .from('hush_room_files')
      .upsert({
        object_path: objectPath,
        code,
        size_bytes: plaintext.length,
        content_type: String(contentType || 'application/octet-stream').slice(0, 100),
        orphaned_at: new Date().toISOString()
      });
    throwSupabaseError('save room file metadata', metadataError);
    return objectPath;
  }

  async downloadFile(code, relativePath) {
    const objectPath = safeObjectPath(code, relativePath);
    const { data: metadata, error: metadataError } = await this.client
      .from('hush_room_files')
      .select('content_type')
      .eq('object_path', objectPath)
      .maybeSingle();
    throwSupabaseError('load room file metadata', metadataError);
    if (!metadata) return null;

    const { data, error } = await this.client.storage.from(BUCKET).download(objectPath);
    if (error?.statusCode === '404' || error?.status === 404) return null;
    throwSupabaseError('download encrypted room file', error);
    return {
      buffer: decryptFile(Buffer.from(await data.arrayBuffer()), this.encryptionKey),
      contentType: metadata.content_type || 'application/octet-stream'
    };
  }

  async deleteFilesForRoom(code) {
    const { data, error } = await this.client.storage.from(BUCKET).list(code, { limit: 1000 });
    throwSupabaseError('list room files', error);
    const files = (data ?? []).filter((entry) => entry?.id).map((entry) => `${code}/${entry.name}`);
    if (files.length) {
      const { error: removeError } = await this.client.storage.from(BUCKET).remove(files);
      throwSupabaseError('delete room files', removeError);
    }
    const { error: metaError } = await this.client.from('hush_room_files').delete().eq('code', code);
    throwSupabaseError('delete room file metadata', metaError);
  }
}

export async function createSupabaseRoomStore({ env = process.env, client, log = console } = {}) {
  const url = env.SUPABASE_URL?.trim();
  const secretKey = env.SUPABASE_SECRET_KEY?.trim();
  if (!url && !secretKey) return null;
  if (!url || !secretKey) {
    throw new Error('Supabase requires both SUPABASE_URL and SUPABASE_SECRET_KEY');
  }
  if (!env.HUSH_FILE_ENCRYPTION_KEY?.trim()) {
    // Room storage can still use the same key as server storage.
    throw new Error('Supabase room storage requires HUSH_FILE_ENCRYPTION_KEY');
  }
  const store = new SupabaseRoomStore({
    client: client ?? createAdminClient(),
    encryptionKey: env.HUSH_FILE_ENCRYPTION_KEY.trim()
  });
  try {
    await store.init();
  } catch (error) {
    if (error?.cause?.code !== 'PGRST205') throw error;
    log.warn?.(
      'Supabase room storage is not enabled because its schema is missing. ' +
      'Hush will continue with local room storage. Apply ' +
      'supabase/migrations/20261231000000_hush_room_storage.sql in the Supabase SQL Editor, ' +
      'then restart Hush to enable cloud room storage.'
    );
    return null;
  }
  return store;
}
