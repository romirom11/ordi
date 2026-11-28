import { describe, it, expect } from 'vitest';
import { findPastedSecrets, redactPastedSecrets, PASTED_SECRET_MARKER as M } from './pasted-secrets';

// Every value below is fake: made up to have the shape of a real one. They are
// put together at runtime so secret scanners (GitHub push protection) do not
// take the source for a leak.
const fake = (...parts: string[]): string => parts.join('');
const FAKE = {
  anthropic: fake('sk-ant-', 'api03-FAKEFAKEFAKEFAKE0000000000000000-FAKE'),
  openai: fake('sk-', 'proj-FAKEondisk0000000000000000000000000000000000001'),
  openrouter: fake('sk-', 'or-v1-FAKE00000000000000000000000000000000000000000000000000000001'),
  ghp: fake('ghp_', 'FAKEfake0000000000000000000000000000'),
  githubPat: fake('github_pat_', '11FAKE0000000000000000_FAKEfakeFAKEfake0000000000'),
  slackBot: fake('xo', 'xb-', '0000000000-0000000000000-FAKEfakeFAKEfake'),
  slackUser: fake('xo', 'xp-', '0000000000-0000000000-FAKEfake'),
  aws: fake('AKIA', 'FAKEFAKE00000000'),
  google: fake('AIza', 'SyFAKE-fake_FAKEfake0000000000000000'),
  stripeLive: fake('sk_', 'live_', 'FAKE0000000000000000000000'),
  stripeTest: fake('sk_', 'test_', 'FAKE0000000000000000000000'),
  stripeRestricted: fake('rk_', 'live_', 'FAKE0000000000000000000000'),
  jwt: fake('eyJhbGciOiJIUzI1NiJ9', '.eyJzdWIiOiJmYWtlLXVzZXIifQ', '.FAKEsignatureFAKE0000'),
};

describe('pasted secrets: provider key formats', () => {
  for (const [name, value] of Object.entries(FAKE)) {
    it(`removes a ${name} key wherever it sits in the text`, () => {
      const text = `Here it is: ${value} – use it for the import.`;
      const out = redactPastedSecrets(text);
      expect(out).not.toContain(value);
      expect(out).toBe(`Here it is: ${M} – use it for the import.`);
    });
  }

  it('removes a key inside a shell command and in quotes', () => {
    const out = redactPastedSecrets(`export ANTHROPIC_API_KEY="${FAKE.anthropic}"\ncurl -H 'x-api-key: ${FAKE.anthropic}' https://api.example.com`);
    expect(out).not.toContain('FAKEFAKE');
    expect(out).toContain(`export ANTHROPIC_API_KEY="${M}"`);
  });

  it('removes a PEM private key block whole, or to the end when it was cut off', () => {
    const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAAFAKEFAKE\nFAKEFAKEFAKE==\n-----END OPENSSH PRIVATE KEY-----';
    expect(redactPastedSecrets(`Deploy key:\n${pem}\nThanks`)).toBe(`Deploy key:\n${M}\nThanks`);
    expect(redactPastedSecrets('key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEFAKE\nFAKE')).toBe(`key:\n${M}`);
    expect(redactPastedSecrets('-----BEGIN PGP PRIVATE KEY BLOCK-----\nFAKE\n-----END PGP PRIVATE KEY BLOCK-----')).toBe(M);
  });

  it('removes the token of an Authorization header and a bare bearer token', () => {
    expect(redactPastedSecrets('curl -H "Authorization: Bearer abc123FAKEtoken456def" https://x.test'))
      .toBe(`curl -H "Authorization: Bearer ${M}" https://x.test`);
    expect(redactPastedSecrets('Authorization: Basic ZmFrZTpGQUtFZmFrZQ=='))
      .toBe(`Authorization: Basic ${M}`);
    expect(redactPastedSecrets('send it with Bearer 9f8FAKEe7d6c5b4a3FAKE'))
      .toBe(`send it with Bearer ${M}`);
  });
});

describe('pasted secrets: passwords and labelled values', () => {
  const cases: [string, string][] = [
    ['password: hunter2', `password: ${M}`],
    ['Password: sunshine', `Password: ${M}`],
    ['**Password:** Qwerty!2024', `**Password:** ${M}`],
    ['пароль: Тест-2024!', `пароль: ${M}`],
    ['Пароль від адмінки: kotik2024', `Пароль від адмінки: ${M}`],
    ['логін admin, пароль — Fake-Pass-77', `логін admin, ${'пароль — '}${M}`],
    ['pwd=FakePwd99', `pwd=${M}`],
    ['DB_PASSWORD=fake-db-pass', `DB_PASSWORD=${M}`],
    ['"password": "fake-json-pw-1"', `"password": "${M}"`],
    ['the staging password is Fake#Pass42.', `the staging password is ${M}.`],
    ['its unlock PIN is 482916', `its unlock PIN is ${M}`],
    ['pin: 0000', `pin: ${M}`],
    ['STRIPE_SECRET_KEY=FAKEFAKEfake00000000000', `STRIPE_SECRET_KEY=${M}`],
    ['api key: 4f9FAKEa8c7FAKE6b5d4e3', `api key: ${M}`],
    ['aws_secret_access_key = FAKEfake0000000000000000FAKEfake00000000', `aws_secret_access_key = ${M}`],
    ['Tester: qa.age@example.com / Sandbox-Pw-0042', `Tester: qa.age@example.com / ${M}`],
  ];
  for (const [text, expected] of cases) {
    it(`"${text}"`, () => expect(redactPastedSecrets(text)).toBe(expected));
  }

  it('removes only the password from a url with user:password@', () => {
    expect(redactPastedSecrets('DATABASE_URL is postgres://app:FakePass99@db.internal:5432/app'))
      .toBe(`DATABASE_URL is postgres://app:${M}@db.internal:5432/app`);
    expect(redactPastedSecrets('clone https://x-access-token:FAKEtoken000@git.example.com/acme/app.git'))
      .toBe(`clone https://x-access-token:${M}@git.example.com/acme/app.git`);
  });

  it('removes each secret of a multi-line paste and leaves the rest', () => {
    const text = 'Staging:\nurl: https://staging.example.com\nlogin: admin\npassword: Fake-Staging-1\ntoken: FAKEfake0000000000000000aaaa';
    expect(redactPastedSecrets(text)).toBe(`Staging:\nurl: https://staging.example.com\nlogin: admin\npassword: ${M}\ntoken: ${M}`);
    expect(findPastedSecrets(text)).toHaveLength(2);
  });
});

describe('pasted secrets: ordinary text stays as it is', () => {
  const untouched = [
    'Fix ORD-12 and ORD-57 before the release.',
    'Run 01JWSGCONN000000000000000A again, see commit a2f9ed4 and 67fb91c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7.',
    'Request id 3f2c1b7e-9a4d-4c2b-8f1e-6d5a4c3b2a10 failed.',
    'The password field must be at least 12 characters.',
    'Reset password: the user clicks the link in the email.',
    'a password: one card with both fields',
    'the password is wrong, ask Olena to reset it',
    'Пароль: потрібно скинути через адмінку',
    'password: ${DB_PASSWORD} in docker-compose, and password=<your password> in the docs',
    'password: string; token: string;',
    'Password: [redacted]',
    'password: ********',
    'The token: it expires after an hour.',
    'tokens used: 15000',
    'Use SECRET_STRIPE_TEST, not a pasted key: api_key=SECRET_STRIPE_TEST',
    'token: process.env.GITHUB_TOKEN',
    'PWD=/home/user/acme',
    `${fake('pk_', 'test_', 'FAKE0000000000000000')} is the publishable key, fine to share`,
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBCiuNM7r471LeGa8Xh9zMiGRpjx/sppllB443jqfPFb ci@example.com',
    'Bearer authentication is configured in nginx.',
    'Authorization: Bearer $TOKEN',
    'Use sk-learn for the model.',
    'git clone https://github.com/acme/app.git and open https://user@example.com/x',
    'Email olena@example.com: she knows the plan.',
    'pin the dependency to 1.2.3, pin: latest',
    'Commit: 4b93382 fix: ORD-53 Codex runs keep their session',
    '![screenshot](/api/files/01JWSGFILE000000000000000A/shot.png)',
  ];
  for (const text of untouched) {
    it(`"${text}"`, () => {
      expect(findPastedSecrets(text)).toEqual([]);
      expect(redactPastedSecrets(text)).toBe(text);
    });
  }
});
