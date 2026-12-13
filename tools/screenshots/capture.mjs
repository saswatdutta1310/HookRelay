import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const BASE_URL = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
const API_KEY = process.env.DEMO_API_KEY;
if (!API_KEY) {
  console.error('DEMO_API_KEY environment variable is required');
  process.exit(1);
}

const OUT_DIR = path.resolve(import.meta.dirname, '../../docs/images');
fs.mkdirSync(OUT_DIR, { recursive: true });

function findCachedChromium() {
  const candidates = [
    path.join(os.homedir(), '.cache/ms-playwright/chromium-1255/chrome-linux64/chrome'),
    path.join(
      os.homedir(),
      '.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell',
    ),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

async function shot(page, filename) {
  const target = path.join(OUT_DIR, filename);
  await page.waitForTimeout(350);
  await page.screenshot({ path: target, fullPage: false });
  console.log(`Captured ${filename}`);
}

async function main() {
  const executablePath = findCachedChromium();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });

  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();

  try {
    // 1. Login screen
    await page.goto(BASE_URL, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Sign in with API Key/i }).waitFor({ state: 'visible' });
    await shot(page, '01-login.png');

    // Sign in with demo API key
    await page.locator('input').first().fill(API_KEY);
    await page.getByRole('button', { name: /Sign in with API Key/i }).click();
    await page.getByRole('button', { name: 'Endpoints' }).waitFor({ state: 'visible', timeout: 15000 });
    await page.waitForTimeout(600);

    // 2. Endpoints list
    const mainArea = page.locator('#main-content');
    await page.getByRole('button', { name: 'Endpoints' }).click();
    await mainArea.getByText('demo-orders').first().waitFor({ state: 'visible', timeout: 10000 });
    await shot(page, '02-endpoints.png');

    // 3. Open circuit breaker (click demo-analytics in #main-content to open Endpoint Detail inspector)
    await mainArea.getByText('demo-analytics').first().click();
    await page.getByText(/Circuit Breaker/i).first().waitFor({ state: 'visible', timeout: 10000 });
    await shot(page, '05-open-circuit.png');

    // 4. Dead letters view
    await page.getByRole('button', { name: /Dead letters/i }).click();
    const clearBtn = page.getByRole('button', { name: /Clear filters/i });
    if (await clearBtn.isVisible().catch(() => false)) {
      await clearBtn.click();
    }
    const deadRow = mainArea.locator('table').getByText(/demo-legacy/i).first();
    await deadRow.waitFor({ state: 'visible', timeout: 10000 });
    await deadRow.click();
    await shot(page, '03-dead-letter.png');

    // 5. Attempt timeline (click retried demo-fulfillment delivery in Deliveries)
    await page.getByRole('button', { name: /^Deliveries/i }).click();
    const retriedRow = mainArea.locator('table').getByText(/demo-fulfillment/i).first();
    await retriedRow.waitFor({ state: 'visible', timeout: 10000 });
    await retriedRow.click();
    await page.getByText(/TIMELINE/i).first().waitFor({ state: 'visible', timeout: 10000 });
    await shot(page, '04-attempt-timeline.png');

    // 6. Attack Lab (test 169.254.169.254 preset)
    await page.getByRole('button', { name: /Attack Lab/i }).click();
    await page.getByText(/SSRF Attack Lab/i).first().waitFor({ state: 'visible', timeout: 10000 });
    const metaPreset = page.getByRole('button', { name: /169\.254\.169\.254/i }).first();
    if (await metaPreset.isVisible()) {
      await metaPreset.click();
      await page.getByText(/BLOCKED/i).first().waitFor({ state: 'visible', timeout: 10000 });
    }
    await shot(page, '06-attack-lab.png');

    // 7. Verify Playground
    await page.getByRole('button', { name: /^Verify/i }).click();
    await page.getByText(/Verify Playground/i).first().waitFor({ state: 'visible', timeout: 10000 });
    const verifyBtn = page.getByRole('button', { name: /Verify Signature/i });
    if (await verifyBtn.isVisible()) {
      await verifyBtn.click();
    }
    await shot(page, '07-verify-playground.png');

    // 8. API Keys
    await page.getByRole('button', { name: /API Keys/i }).click();
    await page.getByText(/Tenant API Keys/i).first().waitFor({ state: 'visible', timeout: 10000 });
    await page.getByText('demo-seed').first().waitFor({ state: 'visible', timeout: 10000 });
    await shot(page, '08-api-keys.png');
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
