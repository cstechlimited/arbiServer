// harvest-cookies.js
const { chromium } = require('playwright');
const fs = require('fs');

(async () => {
  // Launch Chromium with anti‑automation flags
  const browser = await chromium.launch({
    headless: true,                // CI‑friendly
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
      '--disable-features=IsolateOrigins,site-per-process',
    ],
  });

  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
      'Chrome/146.0.0.0 Safari/537.36',
    // Optional: use a real viewport to look more human
    viewport: { width: 1280, height: 800 },
  });

  // Mask the `navigator.webdriver` property
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  const page = await context.newPage();

  try {
    // 1️⃣ Visit the target site and wait for network to be idle
    await page.goto('https://www.betway.com.ng', {
      waitUntil: 'networkidle',
      timeout: 60_000,
    });

    // 2️⃣ Give any JS challenge / redirect a moment to finish
    await page.waitForTimeout(5_000);

    // 3️⃣ Grab *all* cookies for the domain (Playwright returns an array)
    const cookies = await context.cookies();

    // 4️⃣ Save raw JSON (for debugging)
    fs.writeFileSync('betway-cookies.json', JSON.stringify(cookies, null, 2));
    console.log(`✅ Saved ${cookies.length} cookies to betway-cookies.json`);

    // 5️⃣ Build a Cookie‑header string for the trader script
    const cookieString = cookies.map(c => `${c.name}=${c.value}`).join('; ');
    fs.writeFileSync('betway-cookie.txt', cookieString);
    console.log('✅ Cookie string written to betway-cookie.txt');
  } catch (err) {
    console.error('❌ Harvest failed:', err);
    process.exit(1);
  } finally {
    await browser.close();
  }
})();
