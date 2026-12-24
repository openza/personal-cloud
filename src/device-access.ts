import { ContractError } from "./protocol.ts";

/** Access is checked before a request does its work; a device can be revoked in between. */
export function revokedDevice(): ContractError {
  return new ContractError("unauthorized", "This device was revoked.");
}

export async function isRevokedDevice(db: D1Database, deviceId: string): Promise<boolean> {
  return await db.prepare("SELECT 1 FROM devices WHERE device_id=?1 AND revoked_at IS NOT NULL").bind(deviceId).first() !== null;
}
