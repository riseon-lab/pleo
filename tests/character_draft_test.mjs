// Run against a fresh PLEO_MOCK server, like ui_test.mjs.
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';

const browser = await chromium.launch(process.env.PLEO_CHROMIUM_PATH
  ? {executablePath: process.env.PLEO_CHROMIUM_PATH} : {});
try {
  const page = await browser.newPage();
  const requests = [];
  page.on('request', req => {
    if (req.url().endsWith('/api/generate')) requests.push(req.postDataJSON());
  });
  await page.goto(process.env.PLEO_TEST_BASE || 'http://127.0.0.1:3210');
  await page.getByPlaceholder('Password', {exact: true}).fill('pleo-mock-only');
  if (await page.getByPlaceholder('Confirm password').isVisible()) {
    await page.getByPlaceholder('Confirm password').fill('pleo-mock-only');
  }
  await page.locator('#boot button.btn').click();
  await page.locator('[data-path="data-studio"]').click();
  await page.getByText('Generate a character dataset', {exact: true}).click();
  const panel = page.locator('.character-builder');
  const cards = panel.locator('.ds-item');
  const button = name => panel.getByRole('button', {name, exact: true});
  await panel.getByText('Reference photo or sheet (optional with a LoRA)').click();
  await panel.getByLabel('Upload character reference').setInputFiles(
    fileURLToPath(new URL('../frontend/assets/studio-example.jpg', import.meta.url)));
  await panel.getByText('Generation settings for all shots').click();
  await panel.getByLabel('Steps', {exact: true}).fill('1');
  for (const input of await cards.locator('input[type=number]').all()) await input.fill('64');
  await button('Generate 20 shots').click();
  await cards.first().getByText('Complete', {exact: true}).waitFor();
  await page.reload();
  const restored = panel.getByText('Draft restored from this browser tab.');
  await restored.waitFor();
  await panel.getByRole('button', {name: /Generate remaining shots/}).click();
  await panel.getByText('20/20 complete · 20 selected', {exact: true}).waitFor({timeout: 120000});
  assert.equal(requests.length, 20);
  assert(requests[0].ref_image_b64);
  assert(requests.every(r => r.ref_image_b64 === requests[0].ref_image_b64));
  await cards.first().locator('textarea').last().fill('Reviewed portrait');
  await cards.nth(1).getByRole('checkbox').uncheck();
  await panel.getByLabel('Dataset name').fill('Recovered batch');
  await page.route('**/generated/*/finish', route => route.fulfill({status: 502, body: ''}), {times: 1});
  await button('Create Dataset').click();
  await panel.getByText(/Could not save the dataset.*502/).waitFor();
  await page.reload();
  await restored.waitFor();
  assert.equal(await cards.first().locator('textarea').last().inputValue(), 'Reviewed portrait');
  assert.equal(await panel.getByLabel('Dataset name').inputValue(), 'Recovered batch');
  await panel.getByText('20/20 complete · 19 selected', {exact: true}).waitFor();
  await button('Create Dataset').click();
  await page.getByText('19 images · 19 captioned', {exact: true}).waitFor();
  console.log('PASS refreshing during generation and retrying a failed save with reviewed shots');
} finally {
  await browser.close();
}
