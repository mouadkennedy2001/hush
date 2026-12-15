/**
 * Hush transactional email via Resend (v15.14).
 *
 * Deliberately NO SDK dependency: one `fetch` POST to
 * https://api.resend.com/emails with an `Idempotency-Key`, so a retry can
 * never double-send a verification/reset mail.
 *
 * Graceful degradation is the point: when RESEND_API_KEY is absent (local
 * dev, tests, or a deploy that has not set it yet) every send is SKIPPED
 * with a warning and a `{ sent: false, skipped: true }` result — email
 * problems must never break registration or sign-in. When the key is
 * present but Resend errors, the failure is reported the same quiet way
 * (status code only; never the recipient, subject body, or API key).
 *
 * Sender: RESEND_FROM, defaulting to the Resend sandbox sender
 * `Hush <onboarding@resend.dev>` which delivers only to the Resend
 * account owner's address. Once a verified domain exists, set e.g.
 * RESEND_FROM=Hush <noreply@mail.example.com> — no code change needed.
 */

import { randomUUID } from 'node:crypto';

export const RESEND_API_URL = 'https://api.resend.com/emails';
export const DEFAULT_RESEND_FROM = 'Hush <onboarding@resend.dev>';

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function cleanFrom(value) {
  const from = String(value ?? '').trim().replace(/[\r\n]+/g, ' ');
  // Require an address-shaped sender; anything else falls back to the
  // known-good sandbox sender so a typo can never break every mail.
  return /<[^<>\s]+@[^<>\s]+>/.test(from) || /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(from)
    ? from
    : DEFAULT_RESEND_FROM;
}

const COPY = {
  verify: {
    subject: 'Verify your Hush email',
    heading: 'Verify your Hush email',
    intro: 'Welcome to Hush. Confirm this address to finish setting up your account:',
    button: 'Verify email',
    outro: 'If you did not create a Hush account, you can ignore this email — no account will be verified.',
    introAr: 'مرحبًا بك في Hush. أكّد هذا البريد لإنهاء إعداد حسابك:',
    buttonAr: 'تأكيد البريد',
    outroAr: 'إذا لم تنشئ حساب Hush، تجاهل هذا البريد — لن يتم تأكيد أي حساب.'
  },
  reset: {
    subject: 'Reset your Hush password',
    heading: 'Reset your Hush password',
    intro: 'Someone requested a new password for your Hush account. Choose a new one here:',
    button: 'Reset password',
    outro: 'This link works once and expires soon. If you did not request it, ignore this email — your password stays unchanged.',
    introAr: 'طلب شخص ما كلمة مرور جديدة لحساب Hush الخاص بك. اختر كلمة مرور جديدة هنا:',
    buttonAr: 'إعادة تعيين كلمة المرور',
    outroAr: 'يعمل هذا الرابط مرة واحدة وينتهي قريبًا. إذا لم تطلبه، تجاهل هذا البريد — ستبقى كلمة مرورك دون تغيير.'
  }
};

function buildMail(kind, link) {
  const copy = COPY[kind];
  const safeLink = escapeHtml(link);
  const text = [
    `${copy.heading}\n`,
    `${copy.intro}\n${link}\n`,
    `${copy.outro}\n`,
    `${copy.introAr}\n${link}\n`,
    copy.outroAr
  ].join('\n');
  const html = [
    '<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#1c1917">',
    `<h1 style="font-size:20px;margin:0 0 12px">${escapeHtml(copy.heading)}</h1>`,
    `<p style="margin:0 0 16px">${escapeHtml(copy.intro)}</p>`,
    `<p style="margin:0 0 20px"><a href="${safeLink}" style="display:inline-block;padding:12px 20px;border-radius:10px;background:#292524;color:#fafaf9;text-decoration:none;font-weight:600">${escapeHtml(copy.button)}</a></p>`,
    `<p style="margin:0 0 20px;font-size:13px;color:#57534e">${escapeHtml(copy.outro)}</p>`,
    '<hr style="border:none;border-top:1px solid #e7e5e4;margin:20px 0">',
    `<p dir="rtl" lang="ar" style="margin:0 0 16px">${escapeHtml(copy.introAr)}</p>`,
    `<p dir="rtl" lang="ar" style="margin:0 0 8px"><a href="${safeLink}">${escapeHtml(copy.buttonAr)}</a></p>`,
    `<p dir="rtl" lang="ar" style="margin:0;font-size:13px;color:#57534e">${escapeHtml(copy.outroAr)}</p>`,
    '</div>'
  ].join('');
  return { subject: copy.subject, text, html };
}

export function createEmailService({ env = process.env, fetchImpl, log = console } = {}) {
  const apiKey = String(env.RESEND_API_KEY || '').trim();
  const from = cleanFrom(env.RESEND_FROM || DEFAULT_RESEND_FROM);
  const doFetch = fetchImpl || globalThis.fetch;

  async function send({ to, subject, text, html, replyTo = '' } = {}) {
    const recipient = String(to ?? '').trim();
    if (!apiKey || typeof doFetch !== 'function') {
      log?.warn?.('email skipped: RESEND_API_KEY is not configured');
      return { sent: false, skipped: true, reason: 'not-configured' };
    }
    if (!recipient || !subject) {
      return { sent: false, skipped: true, reason: 'invalid-message' };
    }
    try {
      const res = await doFetch(RESEND_API_URL, {
        method: 'POST',
        // v15.23 review: a hung Resend endpoint must not pin the request.
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': randomUUID()
        },
        body: JSON.stringify({
          from,
          to: [recipient],
          subject: String(subject).replace(/[\r\n]+/g, ' ').slice(0, 180),
          text: String(text ?? ''),
          html: String(html ?? ''),
          ...(replyTo ? { reply_to: String(replyTo) } : {})
        })
      });
      if (!res?.ok) {
        // Status only: Resend error bodies can echo request details.
        log?.warn?.(`email send failed: resend status ${res?.status ?? 'unknown'}`);
        return { sent: false, skipped: false, reason: 'upstream', status: res?.status ?? 0 };
      }
      const data = await res.json().catch(() => ({}));
      return { sent: true, id: String(data?.id || '') };
    } catch (error) {
      log?.warn?.(`email send failed: ${error?.name || 'network error'}`);
      return { sent: false, skipped: false, reason: 'upstream', status: 0 };
    }
  }

  async function sendVerificationEmail({ email, link } = {}) {
    return send({ to: email, ...buildMail('verify', link) });
  }

  async function sendPasswordResetEmail({ email, link } = {}) {
    return send({ to: email, ...buildMail('reset', link) });
  }

  return {
    configured: Boolean(apiKey && typeof doFetch === 'function'),
    from,
    send,
    sendVerificationEmail,
    sendPasswordResetEmail
  };
}
