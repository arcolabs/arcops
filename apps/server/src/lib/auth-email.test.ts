import net from 'node:net';
import { afterEach, describe, expect, test } from 'bun:test';

import {
  parseSmtpUrl,
  resolveAuthEmailTransport,
  sendAuthVerificationCode,
  sendOrganizationInvitation,
} from '@/lib/auth-email';

const ORIGINAL_ENV = {
  NODE_ENV: process.env.NODE_ENV,
  RESEND_API_KEY: process.env.RESEND_API_KEY,
  AUTH_EMAIL_FROM: process.env.AUTH_EMAIL_FROM,
  AUTH_EMAIL_WEBHOOK_URL: process.env.AUTH_EMAIL_WEBHOOK_URL,
  AUTH_OTP_TRANSPORT: process.env.AUTH_OTP_TRANSPORT,
  SMTP_URL: process.env.SMTP_URL,
  ARCOPS_SELF_HOSTED: process.env.ARCOPS_SELF_HOSTED,
  BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
};

afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('resolveAuthEmailTransport', () => {
  test('auto-selects console in self-hosted mode when RESEND_API_KEY and SMTP_URL are unset', () => {
    expect(
      resolveAuthEmailTransport({
        NODE_ENV: 'production',
        ARCOPS_SELF_HOSTED: '1',
      }),
    ).toBe('console');
  });

  test('prefers SMTP when SMTP_URL is configured and RESEND_API_KEY is unset', () => {
    expect(
      resolveAuthEmailTransport({
        NODE_ENV: 'production',
        ARCOPS_SELF_HOSTED: '1',
        SMTP_URL: 'smtp://127.0.0.1:1025',
      }),
    ).toBe('smtp');
  });

  test('honors explicit AUTH_OTP_TRANSPORT=console even in production with other keys set', () => {
    expect(
      resolveAuthEmailTransport({
        NODE_ENV: 'production',
        RESEND_API_KEY: 're_live',
        AUTH_OTP_TRANSPORT: 'console',
      }),
    ).toBe('console');
  });

  test('fails closed when AUTH_OTP_TRANSPORT=smtp without SMTP_URL', () => {
    expect(() =>
      resolveAuthEmailTransport({
        AUTH_OTP_TRANSPORT: 'smtp',
      }),
    ).toThrow('SMTP_URL is required');
  });
});

describe('parseSmtpUrl', () => {
  test('parses smtp:// and smtps:// URLs with credentials and default ports', () => {
    expect(parseSmtpUrl('smtp://user%40ex.com:p%40ss@mail.example.com')).toMatchObject({
      hostname: 'mail.example.com',
      port: 587,
      secure: false,
      username: 'user@ex.com',
      password: 'p@ss',
    });
    expect(parseSmtpUrl('smtps://smtp.example.com:2465')).toMatchObject({
      hostname: 'smtp.example.com',
      port: 2465,
      secure: true,
      username: null,
      password: null,
    });
  });

  test('rejects non-smtp protocols', () => {
    expect(() => parseSmtpUrl('http://localhost:1025')).toThrow('Unsupported SMTP protocol');
  });
});

describe('sendAuthVerificationCode', () => {
  test('sends the OTP through the system Resend account', async () => {
    process.env.RESEND_API_KEY = 're_test';
    process.env.AUTH_EMAIL_FROM = 'Arcops Test <auth@test.arcops.cc>';
    delete process.env.AUTH_EMAIL_WEBHOOK_URL;
    delete process.env.AUTH_OTP_TRANSPORT;
    delete process.env.SMTP_URL;
    let request: { url: string; init?: RequestInit } | undefined;

    await sendAuthVerificationCode(
      { email: 'user@example.com', otp: '482901', expiresInMinutes: 10 },
      (async (input, init) => {
        request = { url: String(input), init };
        return new Response(JSON.stringify({ id: 'email_1' }), { status: 200 });
      }) as typeof fetch,
    );

    expect(request?.url).toBe('https://api.resend.com/emails');
    expect(request?.init?.headers).toMatchObject({
      authorization: 'Bearer re_test',
      'content-type': 'application/json',
    });
    const body = JSON.parse(String(request?.init?.body));
    expect(body.from).toBe('Arcops Test <auth@test.arcops.cc>');
    expect(body.to).toEqual(['user@example.com']);
    expect(body.text).toContain('482901');
    expect(body.html).toContain('482901');
  });

  test('uses the development webhook when Resend is not configured', async () => {
    delete process.env.RESEND_API_KEY;
    delete process.env.SMTP_URL;
    delete process.env.AUTH_OTP_TRANSPORT;
    process.env.AUTH_EMAIL_WEBHOOK_URL = 'http://email.test/capture';
    let payload: Record<string, unknown> | undefined;

    await sendAuthVerificationCode(
      { email: 'user@example.com', otp: '123456', expiresInMinutes: 10 },
      (async (_input, init) => {
        payload = JSON.parse(String(init?.body));
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    );

    expect(payload?.to).toBe('user@example.com');
    expect(payload?.text).toContain('123456');
  });

  test('logs OTP to console when ARCOPS_SELF_HOSTED=1 and RESEND_API_KEY is unset in production', async () => {
    delete process.env.RESEND_API_KEY;
    delete process.env.AUTH_EMAIL_WEBHOOK_URL;
    delete process.env.SMTP_URL;
    delete process.env.AUTH_OTP_TRANSPORT;
    process.env.ARCOPS_SELF_HOSTED = '1';
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    const logged: string[] = [];

    await sendAuthVerificationCode(
      { email: 'admin@selfhost.test', otp: '654321', expiresInMinutes: 10 },
      { logImpl: (line) => logged.push(line) },
    );

    expect(logged).toEqual(['[auth-email] code for admin@selfhost.test: 654321']);
  });

  test('logs OTP to console when AUTH_OTP_TRANSPORT=console in production', async () => {
    process.env.RESEND_API_KEY = 're_ignored';
    process.env.AUTH_OTP_TRANSPORT = 'console';
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    const logged: string[] = [];

    await sendAuthVerificationCode(
      { email: 'user@example.com', otp: '991122', expiresInMinutes: 10 },
      { logImpl: (line) => logged.push(line) },
    );

    expect(logged).toEqual(['[auth-email] code for user@example.com: 991122']);
  });

  test('sends OTP over SMTP wire protocol when SMTP_URL is configured', async () => {
    delete process.env.RESEND_API_KEY;
    delete process.env.AUTH_EMAIL_WEBHOOK_URL;
    delete process.env.AUTH_OTP_TRANSPORT;
    process.env.ARCOPS_SELF_HOSTED = '1';
    process.env.AUTH_EMAIL_FROM = 'Arcops <auth@selfhost.local>';

    const transcript: string[] = [];
    let receivedData = '';

    const server = net.createServer((socket) => {
      socket.write('220 mock-smtp.local ESMTP\r\n');
      let buf = '';
      let inData = false;
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        while (true) {
          if (inData) {
            const endIdx = buf.indexOf('\r\n.\r\n');
            if (endIdx === -1) break;
            receivedData += buf.slice(0, endIdx);
            buf = buf.slice(endIdx + 5);
            inData = false;
            socket.write('250 2.0.0 OK queued\r\n');
            continue;
          }
          const lineIdx = buf.indexOf('\r\n');
          if (lineIdx === -1) break;
          const line = buf.slice(0, lineIdx);
          buf = buf.slice(lineIdx + 2);
          transcript.push(line);
          if (line.startsWith('EHLO')) {
            socket.write('250-mock-smtp.local\r\n250 AUTH PLAIN LOGIN\r\n');
          } else if (line.startsWith('AUTH PLAIN')) {
            socket.write('235 2.7.0 Authentication successful\r\n');
          } else if (line.startsWith('MAIL FROM:')) {
            socket.write('250 2.1.0 Ok\r\n');
          } else if (line.startsWith('RCPT TO:')) {
            socket.write('250 2.1.5 Ok\r\n');
          } else if (line === 'DATA') {
            inData = true;
            socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
          } else if (line === 'QUIT') {
            socket.write('221 2.0.0 Bye\r\n');
            socket.end();
          } else {
            socket.write('250 Ok\r\n');
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as net.AddressInfo;
    process.env.SMTP_URL = `smtp://smtpuser:smtppass@127.0.0.1:${address.port}`;

    try {
      await sendAuthVerificationCode({
        email: 'founder@selfhost.local',
        otp: '731942',
        expiresInMinutes: 10,
      });
    } finally {
      server.close();
    }

    const expectedAuth = Buffer.from('\0smtpuser\0smtppass', 'utf8').toString('base64');
    expect(transcript).toContain('EHLO arcops.local');
    expect(transcript).toContain(`AUTH PLAIN ${expectedAuth}`);
    expect(transcript).toContain('MAIL FROM:<auth@selfhost.local>');
    expect(transcript).toContain('RCPT TO:<founder@selfhost.local>');
    expect(transcript).toContain('DATA');
    expect(transcript).toContain('QUIT');
    expect(receivedData).toContain('Subject: Your Arcops sign-in code');
    const textPartMatch = receivedData.match(
      /Content-Type: text\/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/,
    );
    expect(textPartMatch).toBeTruthy();
    const decodedText = Buffer.from(textPartMatch![1].replace(/\s+/g, ''), 'base64').toString(
      'utf8',
    );
    expect(decodedText).toContain('731942');
  });

  test('fails closed in production without an email provider', async () => {
    delete process.env.RESEND_API_KEY;
    delete process.env.AUTH_EMAIL_WEBHOOK_URL;
    delete process.env.SMTP_URL;
    delete process.env.AUTH_OTP_TRANSPORT;
    delete process.env.ARCOPS_SELF_HOSTED;
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';

    await expect(
      sendAuthVerificationCode({ email: 'user@example.com', otp: '123456', expiresInMinutes: 10 }),
    ).rejects.toThrow('Auth email provider is not configured');
  });
});

describe('sendOrganizationInvitation', () => {
  test('sends a workspace invitation with an accept link', async () => {
    process.env.RESEND_API_KEY = 're_test';
    process.env.BETTER_AUTH_URL = 'https://arcops.test';
    delete process.env.AUTH_OTP_TRANSPORT;
    delete process.env.SMTP_URL;
    let payload: Record<string, any> | undefined;

    await sendOrganizationInvitation(
      {
        email: 'member@example.com',
        invitationId: 'invitation-123',
        organizationName: 'Arco Labs',
        inviterName: 'Kai',
        role: 'admin',
      },
      (async (_input, init) => {
        payload = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ id: 'email_invite' }), { status: 200 });
      }) as typeof fetch,
    );

    expect(payload?.to).toEqual(['member@example.com']);
    expect(payload?.subject).toContain('Arco Labs');
    expect(payload?.text).toContain('https://arcops.test/login?orgInvite=invitation-123');
    expect(payload?.html).toContain('Accept invitation');
  });

  test('logs invitation link to console in self-hosted mode without provider keys', async () => {
    delete process.env.RESEND_API_KEY;
    delete process.env.SMTP_URL;
    delete process.env.AUTH_EMAIL_WEBHOOK_URL;
    delete process.env.AUTH_OTP_TRANSPORT;
    process.env.ARCOPS_SELF_HOSTED = '1';
    process.env.BETTER_AUTH_URL = 'http://localhost:8080';
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    const logged: string[] = [];

    await sendOrganizationInvitation(
      {
        email: 'teammate@selfhost.local',
        invitationId: 'inv-456',
        organizationName: 'SelfHost Team',
        inviterName: 'Admin',
        role: 'member',
      },
      { logImpl: (line) => logged.push(line) },
    );

    expect(logged).toEqual([
      '[auth-email] organization invitation for teammate@selfhost.local: http://localhost:8080/login?orgInvite=inv-456',
    ]);
  });
});
