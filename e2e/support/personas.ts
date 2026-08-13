import path from "node:path";

export const PERSONA_NAMES = [
  "renterReady",
  "renterAddressless",
  "renterDebtor",
  "vendorOwner",
  "vendorNoStore",
  "admin",
  "bannedUser",
] as const;

export type PersonaName = (typeof PERSONA_NAMES)[number];

export type E2EPersona = {
  name: PersonaName;
  userId: string;
  email: string;
  password: string;
  storageStatePath: string;
};

export type E2EPersonaManifest = {
  runId: string;
  baseURL: string;
  createdAt: string;
  personas: Record<PersonaName, E2EPersona>;
};

export const E2E_PASSWORD = "E2E-only-password-123";
export const E2E_AUTH_DIRECTORY = path.join(process.cwd(), "e2e", ".auth");
export const E2E_PERSONA_MANIFEST_PATH = path.join(E2E_AUTH_DIRECTORY, "personas.json");

export function personaStorageStatePath(name: PersonaName): string {
  return path.join(E2E_AUTH_DIRECTORY, `${name}.json`);
}
