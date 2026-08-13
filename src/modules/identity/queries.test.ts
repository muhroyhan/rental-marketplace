import { describe, it, expect, afterEach } from "vitest";
import { db } from "@/db/client";
import { Fixtures } from "@/db/testing/fixtures";
import * as identityService from "./service";
import { listPendingKycRequests, findUserByEmail } from "./queries";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

describe("listPendingKycRequests — admin queue (integration, real Postgres)", () => {
  it("includes a pending submission with its document URLs, excludes reviewed ones", async () => {
    const pendingUser = await identityService.signUp(db, {
      name: "Pending Renter",
      email: `pending-${Date.now()}@renthub.local`,
    });
    fixtures.trackUser(pendingUser.id);
    const { kycRequest: pendingKyc } = await identityService.submitIdentification(db, pendingUser.id, {
      type: "ktp",
      number: "1112223334445556",
      fullName: "Pending Renter",
      documentUrl: "https://example.local/pending.jpg",
    });

    const reviewedUser = await identityService.signUp(db, {
      name: "Reviewed Renter",
      email: `reviewed-${Date.now()}@renthub.local`,
    });
    fixtures.trackUser(reviewedUser.id);
    const { kycRequest: reviewedKyc } = await identityService.submitIdentification(db, reviewedUser.id, {
      type: "ktp",
      number: "6665554443332221",
      fullName: "Reviewed Renter",
      documentUrl: "https://example.local/reviewed.jpg",
    });
    await identityService.adminReviewKyc(db, reviewedKyc.id, pendingUser.id, { approve: true });

    const queue = await listPendingKycRequests(db);
    const ids = queue.map((row) => row.id);
    expect(ids).toContain(pendingKyc.id);
    expect(ids).not.toContain(reviewedKyc.id);

    const entry = queue.find((row) => row.id === pendingKyc.id);
    expect(entry?.documentUrls).toEqual(["https://example.local/pending.jpg"]);
    expect(entry?.userEmail).toBe(pendingUser.email);
  });
});

describe("findUserByEmail", () => {
  it("finds an existing user by exact email, null otherwise", async () => {
    const created = await identityService.signUp(db, { name: "Findable", email: `findable-${Date.now()}@renthub.local` });
    fixtures.trackUser(created.id);

    const found = await findUserByEmail(db, created.email);
    expect(found?.id).toBe(created.id);

    expect(await findUserByEmail(db, "nobody-here@renthub.local")).toBeNull();
  });
});
