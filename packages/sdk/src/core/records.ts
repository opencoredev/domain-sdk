import type { DnsRecord } from "./types";

export function deduplicateRecords(records: readonly DnsRecord[]): DnsRecord[] {
  const unique = new Map<string, DnsRecord>();
  for (const record of records) {
    const key = `${record.type}\0${record.name.toLowerCase()}\0${record.value}\0${record.purpose}`;
    const existing = unique.get(key);
    if (!existing || (record.required && !existing.required)) unique.set(key, record);
  }
  return [...unique.values()];
}

export function fullRecordName(name: string, hostname: string): string {
  const clean = name.trim().replace(/\.$/, "").toLowerCase();
  if (!clean || clean === "@") return hostname;
  if (clean === hostname || clean.endsWith(`.${hostname}`) || clean.includes(".")) return clean;
  return `${clean}.${hostname}`;
}
