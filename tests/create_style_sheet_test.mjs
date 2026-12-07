// Run against a fresh PLEO_MOCK server.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';

const browser = await chromium.launch(process.env.PLEO_CHROMIUM_PATH
  ? {executablePath: process.env.PLEO_CHROMIUM_PATH} : {});
try {
  const page = await browser.newPage();
  await page.goto(process.env.PLEO_TEST_BASE || 'http://127.0.0.1:3210');
  await page.getByPlaceholder('Password', {exact: true}).fill('pleo-mock-only');
  if (await page.getByPlaceholder('Confirm password').isVisible()) {
    await page.getByPlaceholder('Confirm password').fill('pleo-mock-only');
  }
  await page.locator('#boot button.btn').click();
  await page.getByRole('heading', {name: 'Create', exact: true}).waitFor();
  const prompt = 'A person walking through a sunlit station';
  await page.locator('.main-prompt').fill(prompt);
  await page.locator('.studio-advanced summary').click();
  await page.getByText('Steps', {exact: true}).locator('..').locator('input').fill('1');
  await page.getByLabel('Output format', {exact: true}).selectOption('Square 512 × 512');
  const images = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 64;
    const context = canvas.getContext('2d');
    return ['red', 'blue'].map(colour => {
      context.fillStyle = colour;
      context.fillRect(0, 0, 64, 64);
      return canvas.toDataURL().split(',')[1];
    });
  });
  const [sheet, reference] = images;
  const file = (name, data) => ({name, mimeType: 'image/png', buffer: Buffer.from(data, 'base64')});
  const sheetInput = page.getByLabel('Style or outfit sheet', {exact: true});
  const role = page.getByLabel('Use sheet for', {exact: true});

  async function generate() {
    const response = page.waitForResponse(r => r.url().endsWith('/api/generate'));
    await page.getByRole('button', {name: 'Generate image', exact: true}).click();
    const result = await response;
    assert(result.ok(), await result.text());
    return result.request().postDataJSON();
  }

  await sheetInput.setInputFiles(file('outfit-sheet.png', sheet));
  await page.getByText('outfit-sheet.png', {exact: true}).waitFor();
  assert.equal(await role.inputValue(), 'outfit');
  const outfit = await generate();
  assert.equal(outfit.ref_image_b64, sheet);
  assert.equal(outfit.extra_images_b64, undefined);
  assert(outfit.prompt.startsWith(prompt + '\n'));
  assert.match(outfit.prompt, /Use <image1> as the outfit reference/);
  assert.match(outfit.prompt, /single scene free of panels, labels and swatches/);
  assert.equal(await page.locator('.main-prompt').inputValue(), prompt);

  await page.getByLabel('Reference image (optional)', {exact: true}).setInputFiles(file('character.png', reference));
  await page.getByText('Reference · character.png', {exact: true}).waitFor();
  await role.selectOption('style');
  const styled = await generate();
  assert.equal(styled.ref_image_b64, reference);
  assert.deepEqual(styled.extra_images_b64, [sheet]);
  assert.match(styled.prompt, /Use <image2> as the style reference/);
  assert.match(styled.prompt, /Follow the prompt for clothing/);
  await page.waitForFunction(async expected => {
    const {api} = await import('/js/api.js');
    const {history} = await api('/api/queue');
    return history.some(job => job.prompt === expected && job.status === 'done' && job.asset_id);
  }, styled.prompt);

  const model = page.getByLabel('Model', {exact: true});
  await model.selectOption('wan-2.2-i2v-a14b-lightning');
  assert.equal(await sheetInput.isVisible(), false);
  await model.selectOption('qwen-image-2.1');
  assert.equal(await role.inputValue(), 'style');
  await page.getByRole('button', {name: 'Remove sheet', exact: true}).click();
  const cleared = await generate();
  assert.equal(cleared.ref_image_b64, reference);
  assert.equal(cleared.extra_images_b64, undefined);
  assert.equal(cleared.prompt, prompt);

  await page.getByRole('button', {name: 'Choose sheet from Library', exact: true}).click();
  await page.getByRole('dialog', {name: 'Choose a style or outfit sheet'})
    .getByRole('button', {name: 'reference', exact: false}).first().click();
  await role.selectOption('both');
  const combined = await generate();
  assert.equal(combined.extra_images_b64.length, 1);
  assert.match(combined.prompt, /Use <image2> as the outfit and style reference/);
  assert.equal(await page.locator('.main-prompt').inputValue(), prompt);

  await page.getByRole('button', {name: 'Car studio', exact: true}).click();
  await page.getByRole('heading', {name: 'Car studio', exact: true}).waitFor();
  assert.equal(await sheetInput.isVisible(), false);
  console.log('PASS Create style and outfit sheet upload, ordered references, Library selection, and clear');
} finally {
  await browser.close();
}
