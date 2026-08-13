import { describe, it, expect } from "vitest";
import { LogChannel } from "./log";

describe("LogChannel — dev-default fallback, no network involved", () => {
  it("records every send instead of calling out anywhere", async () => {
    const channel = new LogChannel("test");
    await channel.send({ to: "+62800", subject: "Halo", message: "Pesan tes" });

    expect(channel.calls).toHaveLength(1);
    expect(channel.calls[0]).toEqual({ to: "+62800", subject: "Halo", message: "Pesan tes" });
  });
});
