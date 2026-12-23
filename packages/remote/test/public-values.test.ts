// Release audit #3: the repository's remote.public.json is unconfigured; a deployment's real values live in
// packages/remote/remote.local.json (git-ignored), which the local Settings switch reads through these helpers.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deploymentPublicValues, publicValuesConfigured, REMOTE_NOT_CONFIGURED } from "../src/connectorConfig";
import { scratch } from "./tmp";

const committed = JSON.parse(readFileSync(join(import.meta.dir, "..", "remote.public.json"), "utf8"));
const LOCAL = { version: 1, relayUrl: "wss://relay.corp.example.com/v1/connect", connectorId: "home",
  googleClientId: "1234-test.apps.googleusercontent.com", workspaceDomain: "corp.example.com" };
const file = (value: unknown) => {
  const path = join(scratch("values-"), "remote.local.json");
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  return path;
};

describe("deployment public values", () => {
  test("the committed file is unconfigured, so a copy of the repository targets no relay or OAuth client", () => {
    expect(publicValuesConfigured(committed)).toBe(false);
    expect(deploymentPublicValues(committed, null)).toBeNull();
    expect(deploymentPublicValues(committed, join(scratch("values-"), "absent.json"))).toBeNull();
    expect(REMOTE_NOT_CONFIGURED).toContain("packages/remote/remote.local.json");
  });
  test("remote.local.json wins when present, with the same fields and rules as the committed file", () => {
    const { version: _, ...values } = LOCAL;
    expect(deploymentPublicValues(committed, file(LOCAL))).toEqual(values);
    expect(deploymentPublicValues(LOCAL, null)).toEqual(values);
    // A blank local file is unconfigured too.
    expect(deploymentPublicValues(LOCAL, file({ version: 1, relayUrl: " ", connectorId: null }))).toBeNull();
  });
  test("a malformed or partly filled values file fails with its own name and the reason", () => {
    expect(() => deploymentPublicValues(committed, file("{not json"))).toThrow("remote.local.json is not valid JSON");
    expect(() => deploymentPublicValues(committed, file({ ...LOCAL, relayUrl: "ws://relay.corp.example.com/v1/connect" })))
      .toThrow("remote.local.json: relayUrl must be wss://");
    expect(() => deploymentPublicValues(committed, file({ ...LOCAL, googleClientId: "" }))).toThrow("remote.local.json: bad googleClientId");
    expect(() => deploymentPublicValues(committed, file({ ...LOCAL, googleClientId: "not-google" })))
      .toThrow("remote.local.json: googleClientId must be a Google OAuth client id");
    expect(() => deploymentPublicValues({ ...LOCAL, connectorId: "" }, null)).toThrow("remote.public.json: bad connectorId");
  });
});
