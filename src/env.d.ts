declare namespace App {
  interface Locals {
    staff?: import('./server/auth.ts').Staff;
  }
  interface SessionData {
    staffId: string;
    /** Shown once on the next staff page. */
    flash: string;
  }
}
