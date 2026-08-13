import { describe, it, expect, afterEach } from "vitest";
import { db } from "@/db/client";
import { Fixtures } from "@/db/testing/fixtures";
import { ConflictError, UnauthorizedError } from "@/lib/errors";
import { requestWithdrawal } from "@/modules/withdrawal/service";
import * as identityService from "./service";
import * as identityQueries from "./queries";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

describe("identity address CRUD (integration, real Postgres) — UI plan §2.3", () => {
  it("creates, lists (default-first), and deletes a user's own address", async () => {
    const userId = await fixtures.createUser();

    const first = await identityService.createUserAddress(db, {
      userId,
      label: "Rumah",
      fullAddress: "Jl. Mawar No. 1",
      city: "Jakarta",
      province: "DKI Jakarta",
      postalCode: "12345",
    });
    fixtures.trackUserAddress(first.id);
    expect(first.isDefault).toBe(false);

    const second = await identityService.createUserAddress(db, {
      userId,
      label: "Kantor",
      fullAddress: "Jl. Sudirman No. 2",
      city: "Jakarta",
      province: "DKI Jakarta",
      postalCode: "54321",
      isDefault: true,
    });
    fixtures.trackUserAddress(second.id);
    expect(second.isDefault).toBe(true);

    const listed = await identityQueries.listUserAddresses(db, userId);
    expect(listed).toHaveLength(2);
    expect(listed[0].id).toBe(second.id); // default sorts first

    await identityService.deleteUserAddress(db, first.id, userId);
    const afterDelete = await identityQueries.listUserAddresses(db, userId);
    expect(afterDelete.map((a) => a.id)).toEqual([second.id]);
  });

  it("unsets a previous default when a new default address is created", async () => {
    const userId = await fixtures.createUser();

    const first = await identityService.createUserAddress(db, {
      userId,
      label: "Rumah",
      fullAddress: "Jl. Mawar No. 1",
      city: "Jakarta",
      province: "DKI Jakarta",
      postalCode: "12345",
      isDefault: true,
    });
    fixtures.trackUserAddress(first.id);

    const second = await identityService.createUserAddress(db, {
      userId,
      label: "Kantor",
      fullAddress: "Jl. Sudirman No. 2",
      city: "Jakarta",
      province: "DKI Jakarta",
      postalCode: "54321",
      isDefault: true,
    });
    fixtures.trackUserAddress(second.id);

    const listed = await identityQueries.listUserAddresses(db, userId);
    const byId = Object.fromEntries(listed.map((a) => [a.id, a.isDefault]));
    expect(byId[first.id]).toBe(false);
    expect(byId[second.id]).toBe(true);
  });

  it("does not delete an address belonging to a different user", async () => {
    const ownerId = await fixtures.createUser();
    const otherId = await fixtures.createUser();

    const address = await identityService.createUserAddress(db, {
      userId: ownerId,
      label: "Rumah",
      fullAddress: "Jl. Mawar No. 1",
      city: "Jakarta",
      province: "DKI Jakarta",
      postalCode: "12345",
    });
    fixtures.trackUserAddress(address.id);

    await identityService.deleteUserAddress(db, address.id, otherId);

    const listed = await identityQueries.listUserAddresses(db, ownerId);
    expect(listed.map((a) => a.id)).toEqual([address.id]);
  });
});

/**
 * Audit U1.1 — `user_bank_info` had no production write path at all (only
 * `Fixtures.createBankInfo` inserted rows), so `requestWithdrawal`'s required `bankInfoId`
 * was unobtainable and withdrawal was dead end to end, `/api/v1/withdrawals` included.
 */
describe("identity bank info CRUD (integration, real Postgres) — audit U1.1", () => {
  it("creates, lists newest-first, and deletes a user's own account", async () => {
    const userId = await fixtures.createUser();

    const first = await identityService.createUserBankInfo(db, {
      userId,
      bankName: "Bank Satu",
      accountNumber: "1234567890",
      accountHolderName: "Pemilik Satu",
    });
    expect(first.userId).toBe(userId);

    const second = await identityService.createUserBankInfo(db, {
      userId,
      bankName: "Bank Dua",
      accountNumber: "9876543210",
      accountHolderName: "Pemilik Dua",
    });

    const listed = await identityQueries.listUserBankInfo(db, userId);
    expect(listed).toHaveLength(2);
    expect(listed[0].id).toBe(second.id); // newest first

    await identityService.deleteUserBankInfo(db, first.id, userId);
    const afterDelete = await identityQueries.listUserBankInfo(db, userId);
    expect(afterDelete.map((row) => row.id)).toEqual([second.id]);
  });

  it("never lists another user's accounts", async () => {
    const ownerId = await fixtures.createUser();
    const otherId = await fixtures.createUser();

    await identityService.createUserBankInfo(db, {
      userId: ownerId,
      bankName: "Bank Rahasia",
      accountNumber: "1111222233",
      accountHolderName: "Pemilik",
    });

    expect(await identityQueries.listUserBankInfo(db, otherId)).toEqual([]);
  });

  it("does not delete an account belonging to a different user", async () => {
    const ownerId = await fixtures.createUser();
    const otherId = await fixtures.createUser();

    const account = await identityService.createUserBankInfo(db, {
      userId: ownerId,
      bankName: "Bank Satu",
      accountNumber: "1234567890",
      accountHolderName: "Pemilik",
    });

    // Ownership lives in the WHERE clause, so a stranger's delete matches zero rows rather
    // than erroring — indistinguishable from "no such id", which is the point.
    await identityService.deleteUserBankInfo(db, account.id, otherId);

    const listed = await identityQueries.listUserBankInfo(db, ownerId);
    expect(listed.map((row) => row.id)).toEqual([account.id]);
  });

  it("refuses to delete an account an existing withdrawal points at, with an explanation", async () => {
    const userId = await fixtures.createUser();
    const account = await identityService.createUserBankInfo(db, {
      userId,
      bankName: "Bank Satu",
      accountNumber: "1234567890",
      accountHolderName: "Pemilik",
    });

    await fixtures.creditBalance(userId, 100_000n);
    await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 50_000n,
      bankInfoId: account.id,
    });

    // `withdrawal_request.bank_info_id` is `onDelete: "restrict"` on purpose — an in-flight
    // payout must not be redirectable. The user still deserves a sentence, not a 500.
    await expect(identityService.deleteUserBankInfo(db, account.id, userId)).rejects.toThrow(
      ConflictError,
    );
  });

  it("produces a bankInfoId `requestWithdrawal` accepts as-is", async () => {
    // The point of U1.1: the id this module now mints needs NO further change in
    // `modules/withdrawal` to be usable. If this ever needs adapting, the prerequisite for
    // U1.8/U1.16 has quietly moved.
    const userId = await fixtures.createUser();
    const account = await identityService.createUserBankInfo(db, {
      userId,
      bankName: "Bank Satu",
      accountNumber: "1234567890",
      accountHolderName: "Pemilik",
    });
    await fixtures.creditBalance(userId, 250_000n);

    const result = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 250_000n,
      bankInfoId: account.id,
    });

    expect(result.amount).toBe(250_000n);
  });

  it("rejects a bankInfoId belonging to someone else", async () => {
    const ownerId = await fixtures.createUser();
    const attackerId = await fixtures.createUser();
    const account = await identityService.createUserBankInfo(db, {
      userId: ownerId,
      bankName: "Bank Korban",
      accountNumber: "1234567890",
      accountHolderName: "Korban",
    });
    await fixtures.creditBalance(attackerId, 250_000n);

    await expect(
      requestWithdrawal(db, {
        scope: "renter",
        scopeId: attackerId,
        userId: attackerId,
        amount: 250_000n,
        bankInfoId: account.id,
      }),
    ).rejects.toThrow(UnauthorizedError);
  });
});

describe("identity.queries.getUserProfile", () => {
  it("returns the profile with no KYC status when none was submitted", async () => {
    const userId = await fixtures.createUser();

    const profile = await identityQueries.getUserProfile(db, userId);
    expect(profile?.id).toBe(userId);
    expect(profile?.latestKycStatus).toBeNull();
  });

  it("returns the latest KYC status after submission", async () => {
    const userId = await fixtures.createUser();
    await identityService.submitIdentification(db, userId, {
      type: "ktp",
      number: "1234567890123456",
      fullName: "Fixture Renter",
      documentUrl: "https://example.local/doc.jpg",
    });

    const profile = await identityQueries.getUserProfile(db, userId);
    expect(profile?.latestKycStatus).toBe("pending");
  });

  it("returns null for a user that does not exist", async () => {
    const profile = await identityQueries.getUserProfile(db, "00000000-0000-0000-0000-000000000000");
    expect(profile).toBeNull();
  });
});
