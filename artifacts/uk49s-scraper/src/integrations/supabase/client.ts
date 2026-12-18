// Supabase client for 49S Predictor.
//
// Only the publishable (anon) key is used here — it is safe to ship to the
// browser. All privileged database access remains server-side (DATABASE_URL,
// service-role keys) and is never referenced in frontend code.
import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = 'https://odklezlqnvhfifyuqxsg.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im9ka2xlemxxbnZoZmlmeXVxeHNnIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTc0Nzg3ODUsImV4cCI6MjExMzA1NDc4NX0.XDQ__tSGb8rKBfEwB_GeI-YYPD2EsgmozjAZBnjoo4o';

export const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
  },
});