export type Role = 'box_office' | 'admin' | 'door';

export type Permission =
  | 'counter.sell'
  | 'counter.refund'
  | 'order.read'
  | 'performance.manage'
  | 'history.read'
  | 'money.review'
  | 'door.scan'
  | 'door.conflicts';

const GRANTED: Record<Role, readonly Permission[]> = {
  box_office: ['counter.sell', 'counter.refund', 'order.read'],
  admin: ['performance.manage', 'history.read', 'money.review', 'door.conflicts'],
  door: ['door.scan', 'door.conflicts'],
};

export const can = (role: Role, permission: Permission): boolean =>
  GRANTED[role].includes(permission);

export const ROLE_NAMES: Record<Role, string> = {
  box_office: 'Box office',
  admin: 'Administrator',
  door: 'Door',
};

/** Where each role starts. */
export const HOME: Record<Role, string> = {
  box_office: '/staff/counter',
  admin: '/staff/performances',
  door: '/door',
};

/** Pages under these paths need the permission. The longest match wins; the rest of /staff needs a login. */
export const PAGE_PERMISSIONS: [prefix: string, permission: Permission][] = [
  ['/staff/counter', 'counter.sell'],
  ['/staff/orders', 'order.read'],
  ['/staff/performances', 'performance.manage'],
  ['/staff/history', 'history.read'],
  ['/staff/money', 'money.review'],
  ['/staff/conflicts', 'door.conflicts'],
  ['/door', 'door.scan'],
  ['/api/door', 'door.scan'],
];
