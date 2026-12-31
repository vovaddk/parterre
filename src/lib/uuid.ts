/** PostgreSQL answers a malformed id with an error, so ids from an address are looked at first. */
export const isUuid = (text: string): boolean => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(text);
