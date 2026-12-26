import { z } from 'zod';

const externalId = z.string().trim().min(1).max(200);
const nullableText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => value || null)
    .nullable()
    .optional();

function jsonSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

const traitsSchema = z
  .record(z.string().trim().min(1).max(100), z.unknown())
  .refine((value) => jsonSize(value) <= 2_048, 'Traits must be at most 2 KB.');

export const productUserInputSchema = z
  .object({
    id: externalId,
    email: z.string().trim().email().max(320).nullable().optional(),
    traits: traitsSchema.optional(),
  })
  .strict();

export const productAccountInputSchema = z
  .object({
    id: externalId,
    name: nullableText(200),
    plan: nullableText(100),
    role: nullableText(100),
    traits: traitsSchema.optional(),
  })
  .strict();

export const browserIdentitySchema = z
  .object({
    user: productUserInputSchema,
    account: productAccountInputSchema.optional(),
  })
  .strict()
  .refine((value) => jsonSize(value) <= 3_072, 'Identity payload must be at most 3 KB.');

// Trusted server-side identity may also state when the product created the
// account. The browser schema deliberately cannot carry it.
export const trustedProductUserInputSchema = productUserInputSchema.extend({
  signed_up_at: z.string().datetime({ offset: true }).optional(),
});

export const identityUpsertSchema = z
  .object({
    user: trustedProductUserInputSchema.optional(),
    account: productAccountInputSchema.optional(),
    visitor_id: externalId.optional(),
    session_id: externalId.optional(),
    stripe_customer_id: externalId.optional(),
  })
  .strict()
  .refine(
    (value) => value.user != null || value.account != null,
    'At least one user or account is required.',
  )
  .superRefine((value, ctx) => {
    if (value.account?.role && !value.user) {
      ctx.addIssue({
        code: 'custom',
        path: ['account', 'role'],
        message: 'An account role requires a user membership.',
      });
    }
    if (value.stripe_customer_id && !value.user && !value.account) {
      ctx.addIssue({
        code: 'custom',
        path: ['stripe_customer_id'],
        message: 'A Stripe customer link requires a user or account.',
      });
    }
  });

export type BrowserIdentityInput = z.infer<typeof browserIdentitySchema>;
export type IdentityUpsertInput = z.infer<typeof identityUpsertSchema>;
