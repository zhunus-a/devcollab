'use strict';
// Sends transactional email (two-factor and verification codes).
//
//   RESEND_API_KEY  – send through Resend (https://resend.com).
//   EMAIL_FROM      – sender, e.g. "DevCollab <login@your-domain.com>".
//                     Default: Resend's test sender, which can only deliver
//                     to the email address of the Resend account owner.
//   MAIL_TRANSPORT=log – development/tests only: print messages to stdout
//                     instead of sending. Never set this in production.

const FROM = process.env.EMAIL_FROM || 'DevCollab <onboarding@resend.dev>';

function transport() {
  if (process.env.RESEND_API_KEY) return 'resend';
  if (process.env.MAIL_TRANSPORT === 'log') return 'log';
  return null;
}

const isConfigured = () => transport() !== null;

class MailError extends Error {}

async function sendMail({ to, subject, text, html }) {
  const kind = transport();
  if (kind === 'log') {
    console.log('[mail] ' + JSON.stringify({ to, subject, text }));
    return;
  }
  if (kind !== 'resend') throw new MailError('Email is not configured');

  let response;
  try {
    response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + process.env.RESEND_API_KEY,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({ from: FROM, to: [to], subject, text, html }),
    });
  } catch (error) {
    console.error('Email send failed:', error.name);
    throw new MailError('Email provider unreachable');
  }
  if (!response.ok) {
    // Log the provider's reason (never the recipient or the code).
    const detail = await response.json().catch(() => ({}));
    console.error('Email provider status:', response.status, detail.name || '', detail.message || '');
    throw new MailError('Email provider refused the message');
  }
}

module.exports = { sendMail, isConfigured, MailError };
