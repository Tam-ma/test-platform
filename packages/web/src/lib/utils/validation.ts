import { z } from 'zod';

export const loginSchema = z.object({
  // Check "required" first, so an empty field says so instead of "invalid email".
  email: z
    .string()
    .min(1, 'Email is required')
    .pipe(z.email('Please enter a valid email address')),
  password: z
    .string()
    .min(1, 'Password is required')
    .min(8, 'Password must be at least 8 characters'),
  rememberMe: z.boolean().optional(),
});

export type LoginFormData = z.infer<typeof loginSchema>;
