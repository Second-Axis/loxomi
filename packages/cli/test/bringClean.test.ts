import { expect, test } from "bun:test";
import { GAP, cleaner, hiddenText, nothingHidden, Quotes } from "../src/bring/clean";

const clean = cleaner(["/Users/anna/work/shop", "/Users/anna/work/shop/.worktrees/fix"], "/Users/anna");
const key = (...parts: string[]) => parts.join("");

test("credentials of every usual form are taken out, and ordinary words about them stay", () => {
  const planted = [key("sk-", "ant-oat01-", "A1b2".repeat(8)), key("ghp", "_", "a1B2".repeat(9)), key("AKIA", "ABCDEFGHIJKLMNOP"), key("xoxb", "-1234567890-abcdefghij"),
    "DB_PASSWORD=swordfish", 'export STRIPE_SECRET="rk live 99"', "postgres://shop:hunter22@db.internal:5432/shop", "the password is hunter2", "api key: 9f-44-aa-1",
    "Authorization: Bearer abcdef0123456789abcdef", "Qm9vdHN0cmFwIFRva2VuIDk4Nzc2NTQ", "a".repeat(63) + "1", key("-----BEGIN RSA ", "PRIVATE KEY-----\nMIIE\n-----END RSA ", "PRIVATE KEY-----")];
  for (const secret of planted) {
    const hid = nothingHidden(), out = clean("Before. " + secret + " After.", hid);
    expect(out).toContain("[hidden]");
    expect(hid.credentials).toBeGreaterThan(0);
    for (const word of ["swordfish", "rk live 99", "hunter22", "hunter2", "9f-44-aa-1", "abcdef0123456789", "Qm9vdHN0", "MIIE", "A1b2", "a1B2", "ABCDEFGH", "1234567890-", "aaaaaaaaaa"]) expect(out).not.toContain(word);
  }
  for (const fine of ["Password rules: at least 12 characters", "The token is expired after a day", "Use basic authentication", "Set API_KEY=$STRIPE_KEY", "TOKEN=<your token>", "commit b35eac46f0d1b35eac46f0d1b35eac46f0d1abcd",
    "Run CheckoutPriceCalculatorIntegrationTest", "bun test packages/cli/test/factorySetup.test.ts"]) expect(clean(fine)).toBe(fine);
});

test("private paths go, paths in the project become relative", () => {
  expect(clean("Open /Users/anna/work/shop/src/cart.ts in /Users/anna/work/shop.")).toBe("Open src/cart.ts in the project folder.");
  expect(clean("cd /Users/anna/work/shop/.worktrees/fix && ls")).toBe("cd . && ls");
  expect(clean("not /Users/anna/work/shop-old/a.ts")).toBe("not [private path]");
  expect(clean("~/Documents/clients/acme.pdf and /Users/bob/x y")).toBe("[private path] and [private path] y");
  expect(clean("/private/tmp/anna-9/out.log, /Volumes/Backup/a")).toBe("[private path], [private path]");
  expect(clean("Settings are in /Users/anna/.config/shop and ~/.ssh/config")).toBe("Settings are in ~/.config/shop and ~/.ssh/config");
  expect(clean("GET /api/users and /home page")).toBe("GET /api/users and /home page");
});

test("email addresses and characters nobody can see go", () => {
  const hid = nothingHidden();
  expect(clean("Ask anna.b@shop.example.net, clone git@github.com:acme/shop.git, use a@example.com\u200b\u202e.", hid)).toBe("Ask [email address], clone git@github.com:acme/shop.git, use a@example.com.");
  expect(hiddenText({ ...hid, credentials: 2, paths: 1 })).toBe("Taken out: 2 credentials, 1 private path and 1 email address.");
  expect(hiddenText(nothingHidden())).toBeUndefined();
});

test("a sentence from a session does not leave word for word, the rest of the text does", () => {
  const quotes = new Quotes();
  quotes.add("Person: please make the refund button blue because the accountants at Birchwood keep clicking the wrong one\nAgent: Done.");
  const hid = nothingHidden();
  expect(quotes.strip("# Refunds\n- Check the totals. Make the refund button blue because the accountants at Birchwood keep missing it. Run the tests.\n- Please, make the refund button blue because the accountants at Birchwood said so\n- Keep it short.", hid))
    .toBe("# Refunds\n- Check the totals. Run the tests.\n- Keep it short.");
  expect(hid.quotes).toBe(2);
  // In instructions a mark stays where the sentence was, as the next one can need it.
  expect(quotes.strip("1. Make the refund button blue because the accountants at Birchwood keep missing it. It must never be red.\n- Please, make the refund button blue because the accountants at Birchwood said so", nothingHidden(), GAP))
    .toBe("1. [sentence taken out] It must never be red.\n- [sentence taken out]");
  expect(quotes.strip("Make the refund button blue because the accountants at Birchwood keep missing it.", nothingHidden(), GAP)).toBe("");
});
