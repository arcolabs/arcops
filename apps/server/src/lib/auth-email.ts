import { createHash, randomUUID } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

import { isSelfHostedMode } from '@/lib/auth-policy';

const RESEND_API_URL = 'https://api.resend.com/emails';
const SEND_TIMEOUT_MS = 10_000;

export type AuthOtpTransport = 'resend' | 'smtp' | 'webhook' | 'console';

export interface SmtpMessage {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface AuthEmailDeps {
  fetchImpl?: typeof fetch;
  smtpSendImpl?: (smtpUrl: string, message: SmtpMessage) => Promise<void>;
  logImpl?: (line: string) => void;
}

interface VerificationCodeEmail {
  email: string;
  otp: string;
  expiresInMinutes: number;
}

interface OrganizationInvitationEmail {
  email: string;
  invitationId: string;
  organizationName: string;
  inviterName: string;
  role: string;
}

export function resolveAuthEmailTransport(
  env: Record<string, string | undefined> = process.env,
): AuthOtpTransport {
  const explicit = env.AUTH_OTP_TRANSPORT?.trim().toLowerCase();
  if (explicit) {
    if (explicit === 'console') return 'console';
    if (explicit === 'smtp') {
      if (!env.SMTP_URL?.trim()) {
        throw new Error('SMTP_URL is required when AUTH_OTP_TRANSPORT=smtp');
      }
      return 'smtp';
    }
    if (explicit === 'resend') {
      if (!env.RESEND_API_KEY?.trim()) {
        throw new Error('RESEND_API_KEY is required when AUTH_OTP_TRANSPORT=resend');
      }
      return 'resend';
    }
    if (explicit === 'webhook') {
      if (!env.AUTH_EMAIL_WEBHOOK_URL?.trim()) {
        throw new Error('AUTH_EMAIL_WEBHOOK_URL is required when AUTH_OTP_TRANSPORT=webhook');
      }
      return 'webhook';
    }
    throw new Error(`Unsupported AUTH_OTP_TRANSPORT: ${explicit}`);
  }

  if (env.RESEND_API_KEY?.trim()) return 'resend';
  if (env.SMTP_URL?.trim()) return 'smtp';
  if (env.AUTH_EMAIL_WEBHOOK_URL?.trim()) return 'webhook';
  if (isSelfHostedMode(env)) return 'console';
  if (env.NODE_ENV === 'production') {
    throw new Error('Auth email provider is not configured');
  }
  return 'console';
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return entities[character];
  });
}

function sanitizeHeader(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function extractAddress(raw: string): string {
  const clean = sanitizeHeader(raw);
  const bracketed = clean.match(/<([^<>\s]+@[^<>\s]+)>/);
  const addr = (bracketed ? bracketed[1] : clean).trim();
  if (!addr || /[\s<>]/.test(addr) || !addr.includes('@')) {
    throw new Error(`Invalid SMTP email address: ${raw}`);
  }
  return addr;
}

function wrapBase64(input: string): string {
  const encoded = Buffer.from(input, 'utf8').toString('base64');
  return encoded.match(/.{1,76}/g)?.join('\r\n') ?? '';
}

function buildMimePayload(msg: SmtpMessage, ehloHost: string): string {
  const boundary = `arcops-${randomUUID().replaceAll('-', '')}`;
  const from = sanitizeHeader(msg.from);
  const to = extractAddress(msg.to);
  const subject = sanitizeHeader(msg.subject);
  const lines = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${randomUUID()}@${ehloHost}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(msg.text),
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(msg.html),
    '',
    `--${boundary}--`,
  ];
  return lines.map((line) => (line.startsWith('.') ? `.${line}` : line)).join('\r\n');
}

interface ParsedSmtpUrl {
  hostname: string;
  port: number;
  secure: boolean;
  username: string | null;
  password: string | null;
  ignoreTls: boolean;
  requireTls: boolean;
}

export function parseSmtpUrl(rawUrl: string): ParsedSmtpUrl {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Invalid SMTP_URL');
  }
  if (url.protocol !== 'smtp:' && url.protocol !== 'smtps:') {
    throw new Error(`Unsupported SMTP protocol: ${url.protocol}`);
  }
  if (!url.hostname) {
    throw new Error('SMTP_URL hostname is required');
  }
  const secure = url.protocol === 'smtps:';
  const port = url.port ? Number(url.port) : secure ? 465 : 587;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid SMTP port: ${url.port}`);
  }
  return {
    hostname: url.hostname,
    port,
    secure,
    username: url.username ? decodeURIComponent(url.username) : null,
    password: url.password ? decodeURIComponent(url.password) : null,
    ignoreTls: url.searchParams.get('ignoreTLS') === 'true',
    requireTls: url.searchParams.get('requireTLS') === 'true',
  };
}

class SmtpClient {
  private socket: net.Socket | tls.TLSSocket;
  private buffer = '';
  private waiters: Array<{ resolve: (line: string) => void; reject: (err: Error) => void }> = [];
  private closedError: Error | null = null;

  constructor(socket: net.Socket | tls.TLSSocket) {
    this.socket = socket;
    this.attachSocket(socket);
  }

  private attachSocket(socket: net.Socket | tls.TLSSocket) {
    socket.setEncoding('utf8');
    socket.setTimeout(SEND_TIMEOUT_MS, () => {
      this.failPending(new Error('SMTP connection timed out'));
      socket.destroy();
    });
    socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      this.flushLines();
    });
    socket.on('error', (err) => {
      this.failPending(err instanceof Error ? err : new Error(String(err)));
    });
    socket.on('close', () => {
      this.failPending(new Error('SMTP connection closed unexpectedly'));
    });
  }

  private detachSocket(socket: net.Socket | tls.TLSSocket) {
    socket.removeAllListeners('data');
    socket.removeAllListeners('error');
    socket.removeAllListeners('close');
    socket.removeAllListeners('timeout');
  }

  private failPending(err: Error) {
    if (!this.closedError) this.closedError = err;
    while (this.waiters.length > 0) {
      this.waiters.shift()!.reject(err);
    }
  }

  private flushLines() {
    while (this.waiters.length > 0) {
      const newlineIdx = this.buffer.indexOf('\n');
      if (newlineIdx === -1) break;
      const line = this.buffer.slice(0, newlineIdx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newlineIdx + 1);
      this.waiters.shift()!.resolve(line);
    }
  }

  private nextLine(): Promise<string> {
    const newlineIdx = this.buffer.indexOf('\n');
    if (newlineIdx !== -1) {
      const line = this.buffer.slice(0, newlineIdx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newlineIdx + 1);
      return Promise.resolve(line);
    }
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  async readResponse(expectedCodes: number[]): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = [];
    let code = 0;
    while (true) {
      const line = await this.nextLine();
      const match = line.match(/^(\d{3})([ -])(.*)$/);
      if (!match) {
        throw new Error(`Malformed SMTP response: ${line}`);
      }
      code = Number(match[1]);
      lines.push(match[3]);
      if (match[2] === ' ') break;
    }
    if (!expectedCodes.includes(code)) {
      throw new Error(`SMTP error ${code}: ${lines.join(' | ')}`);
    }
    return { code, lines };
  }

  async command(cmd: string, expectedCodes: number[]): Promise<{ code: number; lines: string[] }> {
    await this.writeRaw(`${cmd}\r\n`);
    return this.readResponse(expectedCodes);
  }

  writeRaw(data: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.write(data, 'utf8', (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async upgradeTls(servername: string): Promise<void> {
    this.detachSocket(this.socket);
    const tlsSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const upgraded = tls.connect({ socket: this.socket, servername }, () => resolve(upgraded));
      upgraded.once('error', reject);
    });
    this.socket = tlsSocket;
    this.closedError = null;
    this.attachSocket(tlsSocket);
  }

  close() {
    this.socket.end();
  }
}

export async function sendSmtpEmail(smtpUrl: string, message: SmtpMessage): Promise<void> {
  const cfg = parseSmtpUrl(smtpUrl);
  const rawSocket = await new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
    const sock = cfg.secure
      ? tls.connect({ host: cfg.hostname, port: cfg.port, servername: cfg.hostname }, () =>
          resolve(sock),
        )
      : net.createConnection({ host: cfg.hostname, port: cfg.port }, () => resolve(sock));
    sock.setTimeout(SEND_TIMEOUT_MS, () => {
      sock.destroy(new Error('SMTP connection timed out'));
    });
    sock.once('error', reject);
  });

  const client = new SmtpClient(rawSocket);
  try {
    const ehloHost = 'arcops.local';
    await client.readResponse([220]);
    let ehlo = await client.command(`EHLO ${ehloHost}`, [250]);

    const supportsStartTls = ehlo.lines.some((line) => /\bSTARTTLS\b/i.test(line));
    if (!cfg.secure && !cfg.ignoreTls && (supportsStartTls || cfg.requireTls)) {
      await client.command('STARTTLS', [220]);
      await client.upgradeTls(cfg.hostname);
      ehlo = await client.command(`EHLO ${ehloHost}`, [250]);
    }

    if (cfg.username !== null || cfg.password !== null) {
      const user = cfg.username ?? '';
      const pass = cfg.password ?? '';
      const authLine = ehlo.lines.find((line) => /^AUTH\b/i.test(line)) ?? '';
      if (/\bPLAIN\b/i.test(authLine) || !/\bLOGIN\b/i.test(authLine)) {
        const token = Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64');
        await client.command(`AUTH PLAIN ${token}`, [235]);
      } else {
        await client.command('AUTH LOGIN', [334]);
        await client.command(Buffer.from(user, 'utf8').toString('base64'), [334]);
        await client.command(Buffer.from(pass, 'utf8').toString('base64'), [235]);
      }
    }

    const fromAddr = extractAddress(message.from);
    const toAddr = extractAddress(message.to);
    await client.command(`MAIL FROM:<${fromAddr}>`, [250]);
    await client.command(`RCPT TO:<${toAddr}>`, [250, 251]);
    await client.command('DATA', [354]);
    await client.writeRaw(`${buildMimePayload(message, ehloHost)}\r\n.\r\n`);
    await client.readResponse([250]);
    await client.command('QUIT', [221]).catch(() => undefined);
  } finally {
    client.close();
  }
}

function logoImageUrl(): string {
  const baseUrl = process.env.BETTER_AUTH_URL?.trim();
  if (baseUrl && URL.canParse(baseUrl)) {
    return `${baseUrl.replace(/\/$/, '')}/arcops-logo.png`;
  }
  return 'https://arcops.cc/arcops-logo.png';
}

function emailContent(otp: string, expiresInMinutes: number) {
  const safeOtp = escapeHtml(otp);
  const logoUrl = escapeHtml(logoImageUrl());
  return {
    subject: 'Your Arcops sign-in code',
    text: [
      'Arcops',
      '',
      otp,
      '',
      'Enter this code to sign in to Arcops.',
      `This code expires in ${expiresInMinutes} minutes and can only be used once.`,
      '',
      'If you did not request this email, you can ignore it.',
    ].join('\n'),
    html: `<!doctype html>
<html>
  <body style="margin:0;background:#f5f4f2;font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;">
    <div style="display:none;font-size:1px;line-height:1px;max-height:0;opacity:0;overflow:hidden;">
      Your Arcops sign-in code expires in ${expiresInMinutes} minutes.
    </div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f5f4f2;">
      <tr>
        <td align="center" style="padding:36px 16px;">
          <table role="presentation" width="520" cellspacing="0" cellpadding="0" style="width:520px;max-width:100%;background:#ffffff;border:1px solid #e5e3df;border-radius:16px;padding:36px;">
            <tr>
              <td>
                <img src="${logoUrl}" width="137" height="32" alt="Arcops" style="display:block;width:137px;height:32px;border:0;" />
                <p style="margin:34px 0 0;color:#77736d;font-size:11px;font-weight:600;letter-spacing:.16em;text-transform:uppercase;text-align:center;">Your sign-in code</p>
                <p style="margin:14px 0 0;background:#f5f4f2;border:1px solid #e5e3df;border-radius:12px;padding:20px 12px;color:#111111;font-family:ui-monospace,'SF Mono',Menlo,monospace;font-size:38px;font-weight:700;letter-spacing:.28em;line-height:42px;text-align:center;">${safeOtp}</p>
                <p style="margin:24px 0 0;color:#34312d;font-size:15px;line-height:24px;">Enter this code in the sign-in window. It expires in ${expiresInMinutes} minutes and can only be used once.</p>
                <p style="margin:16px 0 0;color:#77736d;font-size:13px;line-height:21px;">If you didn't request this email, you can safely ignore it.</p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`,
  };
}

function normalizeDeps(fetchOrDeps: typeof fetch | AuthEmailDeps = fetch): Required<AuthEmailDeps> {
  if (typeof fetchOrDeps === 'function') {
    return {
      fetchImpl: fetchOrDeps,
      smtpSendImpl: sendSmtpEmail,
      logImpl: (line) => console.info(line),
    };
  }
  return {
    fetchImpl: fetchOrDeps.fetchImpl ?? fetch,
    smtpSendImpl: fetchOrDeps.smtpSendImpl ?? sendSmtpEmail,
    logImpl: fetchOrDeps.logImpl ?? ((line) => console.info(line)),
  };
}

export function resolveAuthEmailFrom(): string {
  return (
    process.env.AUTH_EMAIL_FROM ??
    (isSelfHostedMode() ? 'Arcops <noreply@localhost>' : 'Arcops <auth@arcops.cc>')
  );
}

async function deliverAuthEmail(args: {
  email: string;
  subject: string;
  text: string;
  html: string;
  idempotencySeed: string;
  kind: 'email-otp' | 'organization-invitation';
  consoleSummary: string;
  deps: Required<AuthEmailDeps>;
}): Promise<void> {
  const transport = resolveAuthEmailTransport();
  const from = resolveAuthEmailFrom();

  if (transport === 'resend') {
    const resendApiKey = process.env.RESEND_API_KEY!;
    const idempotencyKey = createHash('sha256').update(args.idempotencySeed).digest('hex');
    const response = await args.deps.fetchImpl(RESEND_API_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${resendApiKey}`,
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
      },
      body: JSON.stringify({
        from,
        to: [args.email],
        subject: args.subject,
        text: args.text,
        html: args.html,
        tags: [
          { name: 'category', value: 'auth' },
          { name: 'kind', value: args.kind },
        ],
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      const label = args.kind === 'email-otp' ? 'auth' : 'invitation';
      throw new Error(`Resend ${label} email failed: ${response.status} ${detail}`.trim());
    }
    return;
  }

  if (transport === 'smtp') {
    await args.deps.smtpSendImpl(process.env.SMTP_URL!, {
      from,
      to: args.email,
      subject: args.subject,
      text: args.text,
      html: args.html,
    });
    return;
  }

  if (transport === 'webhook') {
    const response = await args.deps.fetchImpl(process.env.AUTH_EMAIL_WEBHOOK_URL!, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        to: args.email,
        subject: args.subject,
        text: args.text,
        html: args.html,
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Auth email webhook failed: ${response.status}`);
    }
    return;
  }

  args.deps.logImpl(args.consoleSummary);
}

export async function sendAuthVerificationCode(
  { email, otp, expiresInMinutes }: VerificationCodeEmail,
  fetchOrDeps: typeof fetch | AuthEmailDeps = fetch,
): Promise<void> {
  const content = emailContent(otp, expiresInMinutes);
  await deliverAuthEmail({
    email,
    ...content,
    idempotencySeed: `arcops-email-otp:${email}:${otp}`,
    kind: 'email-otp',
    consoleSummary: `[auth-email] code for ${email}: ${otp}`,
    deps: normalizeDeps(fetchOrDeps),
  });
}

export async function sendOrganizationInvitation(
  { email, invitationId, organizationName, inviterName, role }: OrganizationInvitationEmail,
  fetchOrDeps: typeof fetch | AuthEmailDeps = fetch,
): Promise<void> {
  const baseUrl = process.env.BETTER_AUTH_URL || 'http://localhost:8080';
  const invitationUrl = new URL('/login', baseUrl);
  invitationUrl.searchParams.set('orgInvite', invitationId);
  const safeOrganization = escapeHtml(organizationName);
  const safeInviter = escapeHtml(inviterName);
  const safeRole = escapeHtml(role);
  const logoUrl = escapeHtml(logoImageUrl());
  const content = {
    subject: `${inviterName} invited you to ${organizationName} on Arcops`,
    text: [
      'Arcops',
      '',
      `${inviterName} invited you to join ${organizationName} as ${role}.`,
      '',
      `Accept invitation: ${invitationUrl.toString()}`,
      '',
      'If you were not expecting this invitation, you can ignore this email.',
    ].join('\n'),
    html: `<!doctype html>
<html>
  <body style="margin:0;background:#f5f4f2;font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f5f4f2;">
      <tr>
        <td align="center" style="padding:36px 16px;">
          <table role="presentation" width="520" cellspacing="0" cellpadding="0" style="width:520px;max-width:100%;background:#ffffff;border:1px solid #e5e3df;border-radius:16px;padding:36px;">
            <tr>
              <td>
                <img src="${logoUrl}" width="137" height="32" alt="Arcops" style="display:block;width:137px;height:32px;border:0;" />
                <p style="margin:34px 0 0;color:#111111;font-size:24px;font-weight:600;line-height:32px;">Join ${safeOrganization}</p>
                <p style="margin:14px 0 0;color:#34312d;font-size:15px;line-height:24px;">${safeInviter} invited you to join this workspace as <strong>${safeRole}</strong>.</p>
                <p style="margin:26px 0 0;"><a href="${escapeHtml(invitationUrl.toString())}" style="display:inline-block;border-radius:8px;background:#111111;padding:12px 18px;color:#ffffff;font-size:14px;font-weight:600;text-decoration:none;">Accept invitation</a></p>
                <p style="margin:22px 0 0;color:#77736d;font-size:13px;line-height:21px;">If you were not expecting this invitation, you can safely ignore it.</p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`,
  };
  await deliverAuthEmail({
    email,
    ...content,
    idempotencySeed: `arcops-org-invite:${invitationId}`,
    kind: 'organization-invitation',
    consoleSummary: `[auth-email] organization invitation for ${email}: ${invitationUrl.toString()}`,
    deps: normalizeDeps(fetchOrDeps),
  });
}
