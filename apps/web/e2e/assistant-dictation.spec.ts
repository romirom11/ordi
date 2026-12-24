/**
 * Dictating to the assistant (plan 2026-12-24-006, U1): Chromium's fake
 * microphone, which beeps, and a stub of the transcription service that says
 * what it is told to. The browser's own recognition is a stand-in too:
 * Chromium has the API without the service behind it.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, expect, type Page } from '@playwright/test';
import { api, login } from './utils';

const chromium = process.env.PLAYWRIGHT_CHROMIUM_PATH;
test.use({
  permissions: ['microphone'],
  launchOptions: {
    ...(chromium ? { executablePath: chromium } : {}),
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', ...(chromium ? ['--no-sandbox'] : [])],
  },
});

const SAID = 'Створи таску в OPS перевірити staging після релізу';
let stub: Server;
let address = '';
let recordings: Buffer[] = [];
let answer: { status: number; wait?: Promise<void> } = { status: 200 };

test.beforeAll(async () => {
  stub = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      recordings.push(Buffer.concat(chunks));
      const { status, wait } = answer;
      void Promise.resolve(wait).then(() => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(status === 200 ? { text: SAID } : { error: { message: 'no' } }));
      });
    });
  });
  await new Promise<void>((done) => stub.listen(0, '127.0.0.1', done));
  address = `http://127.0.0.1:${(stub.address() as AddressInfo).port}/v1`;
});
test.afterAll(() => new Promise<void>((done) => { stub.close(() => done()); }));

const setVoice = async (page: Page, body: Record<string, unknown>) =>
  api(page, 'patch', '/assistant/voice', { ...body, version: (await api<{ version: number }>(page, 'get', '/assistant/voice')).version });

/** The assistant on, and the workspace's transcription on or off. */
async function setUp(page: Page, transcription: boolean): Promise<void> {
  answer = { status: 200 };
  await login(page);
  const creds = await api<{ data: unknown[] }>(page, 'get', '/agent-credentials');
  if (!creds.data.length) {
    await api(page, 'post', '/agent-credentials', { provider: 'anthropic', kind: 'api_key', label: 'E2E key', secret: 'sk-ant-e2e-not-a-real-key-0000' });
  }
  await api(page, 'patch', '/assistant/settings', { enabled: true });
  await setVoice(page, { provider: 'custom', baseUrl: address, model: 'whisper', enabled: transcription });
  recordings = [];
  // Every microphone the page opens, to see that each was let go.
  await page.addInitScript(() => {
    const media = navigator.mediaDevices;
    const open = media.getUserMedia.bind(media);
    const streams: MediaStream[] = [];
    Object.assign(window, { streams });
    media.getUserMedia = async (c) => { const s = await open(c); streams.push(s); return s; };
  });
}
test.afterEach(async ({ page }) => { await setVoice(page, { enabled: false }); });

const microphones = (page: Page) => page.evaluate(() =>
  (window as unknown as { streams: MediaStream[] }).streams.map((s) => s.getTracks().map((t) => t.readyState).join()));

const panel = (page: Page) => page.getByRole('complementary', { name: 'Assistant' });
const composer = (page: Page) => panel(page).getByRole('textbox', { name: 'Assistant' });
const microphone = (page: Page) => panel(page).getByRole('button', { name: 'Dictate', exact: true });
const stop = (page: Page) => panel(page).getByRole('button', { name: 'Stop and add the text' });

async function openPanel(page: Page): Promise<void> {
  await page.goto('/projects');
  await page.locator('[data-assistant-launcher]').click();
  await expect(composer(page)).toBeVisible();
  await panel(page).getByRole('button', { name: 'New conversation' }).click();
  await composer(page).fill('');
}
async function listen(page: Page): Promise<void> {
  await microphone(page).click();
  const go = panel(page).getByRole('button', { name: 'Start dictating' });
  await expect(go.or(stop(page))).toBeVisible();
  if (await go.isVisible()) await go.click();
  await expect(stop(page)).toBeFocused();
}

test('what was said lands at the cursor, unsent, and the microphone goes off', async ({ page }) => {
  await setUp(page, true);
  await openPanel(page);
  await composer(page).fill('First. Last.');
  await composer(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(6, 6));

  // The first time says where the voice goes, before anything listens.
  await microphone(page).click();
  await expect(panel(page).getByRole('heading', { name: 'Where your voice goes' })).toBeVisible();
  await expect(panel(page).getByText(new URL(address).host)).toBeVisible();
  expect(await microphones(page)).toEqual([]);
  await panel(page).getByRole('button', { name: 'Start dictating' }).click();
  await expect(stop(page)).toBeFocused();
  // The level follows the fake microphone, whose beep a second is too short for anything but every frame.
  await page.waitForFunction(() => Number(document.querySelector<HTMLElement>('[data-dictation-level]')?.style.getPropertyValue('--level')) > 0.05);
  await expect(panel(page).getByText(/^0:\d[1-9] \/ 3:00$/)).toBeVisible();

  await page.keyboard.press('Enter');
  await expect(composer(page)).toHaveValue(`First. ${SAID} Last.`);
  await expect(composer(page)).toBeFocused();
  await expect(panel(page).getByRole('status').filter({ hasText: 'The text is in the message' })).toHaveCount(1);
  expect(await composer(page).evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(7 + SAID.length);
  expect(await microphones(page)).toEqual(['ended']);
  expect(recordings).toHaveLength(1);
  expect(recordings[0]!.includes(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))).toBe(true);
  expect(await panel(page).locator('[data-message]').count()).toBe(0);

  // Told once.
  await microphone(page).click();
  await expect(stop(page)).toBeFocused();
  await page.keyboard.press('Escape');
});

test('Escape and closing the panel let the microphone go and send nothing', async ({ page }) => {
  await setUp(page, true);
  await openPanel(page);
  await listen(page);
  await page.keyboard.press('Escape');
  await expect(stop(page)).toHaveCount(0);
  await expect(panel(page)).toBeVisible();
  await expect(microphone(page)).toBeFocused();
  expect(await microphones(page)).toEqual(['ended']);

  await listen(page);
  await panel(page).getByRole('button', { name: 'Close the assistant' }).click();
  await expect(panel(page)).toHaveCount(0);
  expect(await microphones(page)).toEqual(['ended', 'ended']);
  expect(recordings).toHaveLength(0);
});

test('the text goes to the conversation it was started in', async ({ page }) => {
  await setUp(page, true);
  const { conversation } = await api<{ conversation: { id: string } }>(page, 'post', '/assistant/conversations', { text: 'Another chat' });
  await openPanel(page);
  await composer(page).fill('For the new one:');
  await listen(page);
  let release = () => {};
  answer = { status: 200, wait: new Promise((done) => { release = done; }) };

  // Under the list the microphone is still seen, with where its text will go.
  await panel(page).getByRole('button', { name: /^Conversations/ }).click();
  await expect(stop(page)).toBeVisible();
  await expect(panel(page).getByText('The text will go to the conversation you started it in.')).toBeVisible();
  await panel(page).getByText('Another chat').first().click();
  await stop(page).click();
  await composer(page).fill('Typed elsewhere');
  await expect.poll(() => recordings.length).toBe(1);
  release();
  await expect(panel(page).getByText('Turning it into text…', { exact: true }).first()).toHaveCount(0);
  await expect(composer(page)).toHaveValue('Typed elsewhere');
  await composer(page).fill('');
  await panel(page).getByRole('button', { name: 'New conversation' }).click();
  await expect(composer(page)).toHaveValue(`For the new one: ${SAID}`);
  await composer(page).fill('');
  await api(page, 'patch', `/assistant/conversations/${conversation.id}`, { archived: true });
});

test('a recording the service did not take is sent again, not spoken again', async ({ page }) => {
  await setUp(page, true);
  await openPanel(page);
  await listen(page);
  answer = { status: 503 };
  await stop(page).click();
  await expect(panel(page).getByRole('alert')).toContainText('The transcription service does not answer.');
  expect(await microphones(page)).toEqual(['ended']);
  answer = { status: 200 };
  await panel(page).getByRole('button', { name: 'Try again' }).click();
  await expect(composer(page)).toHaveValue(SAID);
  expect(recordings).toHaveLength(2);
  expect(await microphones(page)).toHaveLength(1);
});

test('a service that changed meanwhile gets the recording only after the speaker is told', async ({ page }) => {
  await setUp(page, true);
  let elsewhere = 0;
  const other = createServer((req, res) => {
    req.resume();
    req.on('end', () => { elsewhere += 1; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ text: SAID })); });
  });
  await new Promise<void>((done) => other.listen(0, '127.0.0.1', done));
  const host = `127.0.0.1:${(other.address() as AddressInfo).port}`;
  try {
    await openPanel(page);
    await listen(page);
    await setVoice(page, { baseUrl: `http://${host}/v1` });
    expect(elsewhere).toBe(1); // the check
    await stop(page).click();
    await expect(panel(page).getByRole('heading', { name: 'Where your voice goes' })).toBeVisible();
    await expect(panel(page).getByText(host)).toBeVisible();
    expect(recordings).toHaveLength(0);
    expect(elsewhere).toBe(1);
    await panel(page).getByRole('button', { name: 'Send the recording' }).click();
    await expect(composer(page)).toHaveValue(SAID);
    expect(elsewhere).toBe(2);
    expect(await microphones(page)).toEqual(['ended']);
    // Told now: the next one starts at once.
    await microphone(page).click();
    await expect(stop(page)).toBeFocused();
    await page.keyboard.press('Escape');
  } finally {
    await new Promise<void>((done) => { other.close(() => done()); other.closeAllConnections(); });
  }
});

for (const [how, leave] of [
  ['the window is hidden', (page: Page) => page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  })],
  ['the panel is closed', (page: Page) => panel(page).getByRole('button', { name: 'Close the assistant' }).click()],
] as const) {
  test(`a microphone allowed only after ${how} is let go at once`, async ({ page }) => {
    await setUp(page, true);
    await page.addInitScript(() => {
      const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (c) => { await new Promise<void>((grant) => Object.assign(window, { grant })); return open(c); };
    });
    await openPanel(page);
    await microphone(page).click();
    await panel(page).getByRole('button', { name: 'Start dictating' }).click();
    await expect(panel(page).locator('[data-phase=asking]')).toBeVisible();
    await leave(page);
    await page.evaluate(() => (window as unknown as { grant: () => void }).grant());
    await expect.poll(() => microphones(page)).toEqual(['ended']);
    await expect(stop(page)).toHaveCount(0);
    expect(recordings).toHaveLength(0);
  });
}

test('a double press opens one microphone', async ({ page }) => {
  await setUp(page, true);
  await openPanel(page);
  await listen(page);
  await page.keyboard.press('Escape');
  await expect(microphone(page)).toBeEnabled();
  await microphone(page).evaluate((el: HTMLElement) => { el.click(); el.click(); });
  await expect(stop(page)).toBeFocused();
  expect(await microphones(page)).toEqual(['ended', 'live']);
  await stop(page).click();
  await expect(composer(page)).toHaveValue(SAID);
  expect(recordings).toHaveLength(1);
  expect(await microphones(page)).toEqual(['ended', 'ended']);
});

test('the first message of a new chat, sent while a recording becomes text, takes the text with it', async ({ page }) => {
  await setUp(page, true);
  await openPanel(page);
  await listen(page);
  let release = () => {};
  answer = { status: 200, wait: new Promise((done) => { release = done; }) };
  await stop(page).click();
  await expect.poll(() => recordings.length).toBe(1);
  const about = `Sent meanwhile ${Date.now()}`;
  await composer(page).fill(about);
  await composer(page).press('Enter');
  await expect(panel(page).locator('[data-message]').getByText(about, { exact: true })).toBeVisible();
  await expect(composer(page)).toHaveValue('');
  release();
  await expect(composer(page)).toHaveValue(SAID);
  await panel(page).getByRole('button', { name: 'New conversation' }).click();
  await expect(composer(page)).toHaveValue('');
  const mine = (await api<{ data: Array<{ id: string; preview: string }> }>(page, 'get', '/assistant/conversations')).data.filter((c) => c.preview.includes(about));
  expect(mine).toHaveLength(1);
  await api(page, 'patch', `/assistant/conversations/${mine[0]!.id}`, { archived: true });
});

test('a refused microphone says how to allow it', async ({ page }) => {
  await setUp(page, true);
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('no', 'NotAllowedError'));
  });
  await openPanel(page);
  await microphone(page).click();
  await panel(page).getByRole('button', { name: 'Start dictating' }).click();
  await expect(panel(page).getByRole('alert')).toContainText('Allow it for this site');
});

test('without transcription the browser recognises, one language at a time', async ({ page }) => {
  await setUp(page, false);
  await page.addInitScript(() => {
    class Recognition extends EventTarget {
      lang = '';
      start(): void { setTimeout(() => this.dispatchEvent(new Event('start')), 20); setTimeout(() => this.say('створи'), 200); }
      stop(): void { this.say('створи задачу'); this.dispatchEvent(new Event('end')); }
      abort(): void { this.dispatchEvent(new Event('end')); }
      say(words: string): void { this.dispatchEvent(Object.assign(new Event('result'), { results: [[{ transcript: `${words} ${this.lang}` }]] })); }
    }
    Object.assign(window, { SpeechRecognition: Recognition, webkitSpeechRecognition: Recognition });
  });
  await openPanel(page);
  await panel(page).getByRole('button', { name: 'Dictating in English. Switch to Ukrainian' }).click();
  await page.reload();
  await openPanel(page);
  await expect(panel(page).getByRole('button', { name: 'Dictating in Ukrainian. Switch to English' })).toBeVisible();
  await microphone(page).click();
  await expect(panel(page).getByText('may send the sound to')).toBeVisible();
  await panel(page).getByRole('button', { name: 'Start dictating' }).click();
  await expect(panel(page).getByText('створи uk-UA')).toBeVisible();
  await stop(page).click();
  await expect(composer(page)).toHaveValue('створи задачу uk-UA');
  expect(await microphones(page)).toEqual(['ended']);
  expect(recordings).toHaveLength(0);
});

test('no microphone where nothing can recognise: Firefox, or the desktop app without transcription', async ({ page }) => {
  await setUp(page, false);
  await page.addInitScript(() => {
    if (localStorage.getItem('as-desktop')) {
      localStorage.setItem('ordi:apiUrl', location.origin);
      Object.assign(window, { __TAURI__: {} });
    } else Object.assign(window, { SpeechRecognition: undefined, webkitSpeechRecognition: undefined });
  });
  await openPanel(page);
  await expect(microphone(page)).toHaveCount(0);
  await page.evaluate(() => localStorage.setItem('as-desktop', '1'));
  await openPanel(page);
  await expect(microphone(page)).toHaveCount(0);
});

test('the Voice card saves a service only after it answered', async ({ page }) => {
  await setUp(page, false);
  await page.goto('/settings/agents');
  const card = page.getByRole('region', { name: 'Voice' });
  await card.getByLabel('Service').selectOption('custom');
  await card.getByLabel('Address, with /v1').fill(address);
  await card.getByLabel('Model').fill('whisper-large');
  const key = card.getByLabel('API key, if the server asks for one');
  // A key is typed for one address: it does not follow to another.
  await key.fill('typed-for-this-address');
  await card.getByLabel('Address, with /v1').fill(`${address}/other`);
  await expect(key).toHaveValue('');
  await card.getByLabel('Address, with /v1').fill(address);
  await key.fill('typed-for-this-server');
  await card.getByLabel('Service').selectOption('openai');
  await expect(card.getByLabel('API key', { exact: true })).toHaveValue('');
  await card.getByLabel('Service').selectOption('custom');
  await card.getByLabel('Address, with /v1').fill(address);
  await card.getByLabel('Model').fill('whisper-large');
  await key.fill('a-key-for-the-stub');
  answer = { status: 401 };
  await card.getByRole('button', { name: 'Check and save' }).click();
  await expect(page.getByRole('alert').getByText('The service refused the key.')).toBeVisible();
  answer = { status: 200 };
  await card.getByRole('button', { name: 'Check and save' }).click();
  await expect(page.getByText('The service answered. Voice settings saved').first()).toBeVisible();
  await expect(card.getByRole('button', { name: 'Remove the key' })).toBeVisible();
  await card.getByRole('switch', { name: 'Voice' }).click();
  await expect(card.getByText(`Recordings go to ${new URL(address).host}`)).toBeVisible();
  await expect(card.getByLabel('API key, if the server asks for one')).toHaveValue('');
});
