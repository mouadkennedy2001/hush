import fs from 'node:fs/promises';
import path from 'node:path';

const PROFILE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const PROFILE_ID = /^[A-Za-z0-9-]{8,64}$/;

export class ProfileManager {
  static async get(id, uploadsDir) {
    if (!PROFILE_ID.test(String(id || ''))) return null;
    const directory = path.join(uploadsDir, 'profiles');
    for (const extension of PROFILE_EXTENSIONS) {
      const filePath = path.join(directory, `${id}${extension}`);
      try {
        const stat = await fs.stat(filePath);
        return { pictureUrl: `/uploads/profiles/${id}${extension}?v=${Math.trunc(stat.mtimeMs)}` };
      } catch {
        // Check the next supported image extension.
      }
    }
    return null;
  }

  static async uploadPicture(id, buffer, extension, uploadsDir) {
    if (!PROFILE_ID.test(String(id || '')) || !PROFILE_EXTENSIONS.has(extension)) {
      throw new Error('invalid-profile-picture');
    }
    const directory = path.join(uploadsDir, 'profiles');
    await fs.mkdir(directory, { recursive: true });
    for (const existingExtension of PROFILE_EXTENSIONS) {
      try {
        await fs.unlink(path.join(directory, `${id}${existingExtension}`));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    const filePath = path.join(directory, `${id}${extension}`);
    await fs.writeFile(filePath, buffer);
    const stat = await fs.stat(filePath);
    return `/uploads/profiles/${id}${extension}?v=${Math.trunc(stat.mtimeMs)}`;
  }
}
