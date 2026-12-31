# The page from the README

[checkout.html](checkout.html) is a checkout we broke on purpose. Its tests pass and its code runs without an error. See what your AI finds before you read on.

Serve the page on your machine:

```bash
python3 -m http.server 8000 --bind 127.0.0.1 --directory docs/demo
```

Then ask your AI:

```text
Run "npm install -g pixelcheck", then "pixelcheck skills get" to learn how to use it.
Look at http://127.0.0.1:8000/checkout.html as a customer on a phone, and tell me the worst problems, worst first.
```

Or ask it one of the other questions from the README:

- "Is this checkout trying to trick me?"
- "Go through this checkout as the 72-year-old retired teacher on an iPad. Where do they hesitate, and what do they end up paying for?"
- "Look at this checkout as a customer on a phone, fix the worst problems, and look again to make sure. Keep our design, and change as little as you can."

## What is wrong with it

<details>
<summary>Show the problems</summary>

1. On a phone, the cookie banner covers the Pay button.
2. The page promises free delivery on every order, and charges €4.90 for it.
3. A subscription for €9.90 a month is ticked already, in small, pale letters.
4. One label is still in German: "Postleitzahl".

Those are the ones we put in. The AI in the README found two more: the form takes an order without an email address, and the last page shows neither an order number nor what was paid.

</details>

## The tests that pass

Save this as `tests/e2e/checkout.spec.ts` in an empty folder and run `pixelcheck test` there, while the page is being served:

```ts
import { test, expect } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.goto("http://127.0.0.1:8000/checkout.html");
});

test("the total is right", async ({ page }) => {
  await expect(page.locator("#total")).toHaveText("€28.90");
});

test("the pay button is there", async ({ page }) => {
  await expect(page.getByRole("button", { name: "Pay €28.90" })).toBeVisible();
});

test("paying shows the thank-you page", async ({ page }) => {
  await page.getByRole("button", { name: "Pay €28.90" }).click();
  await expect(page.getByRole("heading", { name: "Thank you for your order" })).toBeVisible();
});
```

They are ordinary tests, and each is right about what it checks. They run at the size of a computer screen, where the banner is in a corner. Nobody told them to look at the rest.
