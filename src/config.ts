// Public configuration. Safe to ship: the publishable key only works through
// row-level security, and every row belongs to the signed-in owner.
export const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL ?? 'https://diorfinruchikdsbwkhs.supabase.co';
export const SUPABASE_KEY = import.meta.env.VITE_SUPABASE_KEY ?? 'sb_publishable_gpiZrQ5CVSBoxZ4UyTttnw_np8nQwoI';
export const API_URL = `${SUPABASE_URL}/functions/v1/api`;
export const APP_VERSION = '0.1.0';
export const APP_NAME = 'Money Follows';
