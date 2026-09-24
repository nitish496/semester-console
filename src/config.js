// Both values are public by design — they ship to every browser that opens
// the app. What keeps the data private is the Row Level Security policy on
// the console_state table (each signed-in user can only reach their own row).
// Never put a Supabase *secret* key (sb_secret_…) in this repo or any file
// the site serves.
export const SUPABASE_URL = "https://gcdpdndograpsyzdzanj.supabase.co";
export const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_UaeLfZJoGyaVu4iVhmMUIQ_jBdOdMFK";
