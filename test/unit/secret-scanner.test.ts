import { describe, expect, test } from "bun:test";
import { scanSecrets, redactSecrets, redactSecretsInObject, shouldBlockPersistence } from "../../src/secret-scanner";

describe("secret scanner", () => {
  test("detects high-confidence OpenAI-style key", () => {
    const result = scanSecrets("OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789");
    expect(result.findings.some((f) => f.kind === "openai_api_key" && f.confidence === "high")).toBe(true);
    expect(result.hasHighConfidenceSecret).toBe(true);
  });

  test("detects GitHub token", () => {
    const result = scanSecrets("token ghp_abcdefghijklmnopqrstuvwxyz0123456789ABCD");
    expect(result.findings.some((f) => f.kind === "github_token")).toBe(true);
  });

  test("detects AWS access key", () => {
    const result = scanSecrets("AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE");
    expect(result.findings.some((f) => f.kind === "aws_access_key")).toBe(true);
  });

  test("detects private key block", () => {
    const result = scanSecrets("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----");
    expect(result.findings.some((f) => f.kind === "ssh_private_key")).toBe(true);
  });

  test("detects bearer token", () => {
    const result = scanSecrets("Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ");
    expect(result.findings.some((f) => f.kind === "bearer_token")).toBe(true);
  });

  test("detects env style secret", () => {
    const result = scanSecrets("DATABASE_PASSWORD=super-secret-password-value");
    expect(result.findings.some((f) => f.kind === "env_secret")).toBe(true);
  });

  test("does not flag normal code or prose", () => {
    const result = scanSecrets("Use bun test before typecheck and keep JSONL canonical.");
    expect(result.findings).toHaveLength(0);
    expect(shouldBlockPersistence(result)).toBe(false);
  });

  test("redacts raw secret values", () => {
    const input = "ghp_abcdefghijklmnopqrstuvwxyz0123456789ABCD";
    const redacted = redactSecrets(input);
    expect(redacted).toContain("[redacted_secret:github_token]");
    expect(redacted).not.toContain(input);
  });

  test("redacts nested objects", () => {
    const input = { text: "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ", keep: "safe" };
    const redacted = redactSecretsInObject(input) as typeof input;
    expect(redacted.text).toContain("[redacted_secret:bearer_token]");
    expect(redacted.keep).toBe("safe");
  });
});

describe("credential literal privacy coverage",()=>{
 test("recognizes synthetic secret-shaped payment credential in prose",()=>{
  const value=["sk","test","FixtureOnly"+"0123456789".repeat(3)].join("_");
  const result=scanSecrets("The password is "+value+".");
  expect(shouldBlockPersistence(result)).toBe(true);
  expect(result.redacted).not.toContain(value);
 });
 test("recognizes quoted and mixed-character explicit credential assignments",()=>{
  for(const text of ['The password is "fixture-only-value".',"Client secret: fixture0123456789"]){
   expect(shouldBlockPersistence(scanSecrets(text))).toBe(true);
  }
 });
 test("ordinary credential-handling guidance and identifier discussion stay usable",()=>{
  for(const text of ["Store passwords in a secret manager.","The password is required.","Use API key authentication.","Never log the access token.","The API key is configured externally."]){
   expect(shouldBlockPersistence(scanSecrets(text))).toBe(false);
  }
 });
});

 test("quoted descriptions are medium confidence, recognized credential values stay high",()=>{
  for(const input of ['The password is "stored in the secret manager".','The API key is "managed externally".']){
   const scan=scanSecrets(input);
   expect(scan.findings.some(f=>f.confidence==="medium")).toBe(true);
   expect(shouldBlockPersistence(scan)).toBe(false);
  }
  const fixture=["sk","test","FixtureOnly"+"0123456789".repeat(3)].join("_");
  expect(shouldBlockPersistence(scanSecrets('The password is "'+fixture+'".'))).toBe(true);
  expect(shouldBlockPersistence(scanSecrets('The password is "a synthetic literal passphrase".'))).toBe(true);
  expect(shouldBlockPersistence(scanSecrets('PASSWORD="managed externally"'))).toBe(true);
 });

test("blocks and fully redacts bare and scoped key shapes without an assignment", () => {
  for (const prefix of ["sk-", "sk-proj-", "sk-live-", "sk-test-"]) {
    for (const end of ["Z", "-", "_"]) {
      const token = prefix + "a".repeat(31) + end;
      const scan = scanSecrets("Our project uses token " + token + ".");
      expect(shouldBlockPersistence(scan)).toBe(true);
      expect(scan.findings[0]?.kind).toBe("openai_api_key");
      expect(scan.redacted).toBe("Our project uses token " + scan.findings[0]?.redaction + ".");
    }
  }
  expect(scanSecrets("Our project uses sk-tools.").findings).toHaveLength(0);
});
