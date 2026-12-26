/**
 * A custom step's handler that works the page the way a person does, and
 * returns what the page then showed. It uses only the Playwright page.
 */
export default async function handsOn(step, ctx) {
  const { page } = ctx;
  const seen = {};

  // Mouse and keyboard at coordinates, not at elements.
  const box = await page.locator("#name").boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.keyboard.type("Ada");
  await page.keyboard.press("Tab");
  await page.selectOption("#size", "L");
  await page.check("#agree");
  await page.locator("#hover").hover();
  await page.setInputFiles("#file", { name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });

  // An open shadow root and an iframe.
  await page.locator("shadow-box button").click();
  await page.frameLocator("#inner").locator("#in-frame").click();

  // A dialog the page waits for, and a new window.
  page.once("dialog", (dialog) => void dialog.accept("from the dialog"));
  await page.click("#ask");
  const [popup] = await Promise.all([page.waitForEvent("popup"), page.click("#open")]);
  await popup.waitForLoadState();
  seen.popup = { title: await popup.title(), opener: await popup.evaluate(() => window.opener !== null) };
  await popup.close();
  seen.pages = page.context().pages().length;

  seen.log = await page.evaluate(() => globalThis.events);
  seen.device = await page.evaluate(() => ({
    ua: navigator.userAgent,
    languages: navigator.languages,
    size: [innerWidth, innerHeight, devicePixelRatio],
    touch: navigator.maxTouchPoints,
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    webdriver: navigator.webdriver,
  }));
  seen.cookies = (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).sort();
  return { status: "pass", output: seen };
}
