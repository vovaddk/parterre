import { z } from 'zod';

/** One line of text typed by a person. PostgreSQL cannot store a zero byte, and no name needs a control character. */
export const line = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .regex(/^\P{Cc}*$/u, 'Please leave out line breaks and other control characters.');
