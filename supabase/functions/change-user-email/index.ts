// Changes a user's login email and profile email together. Admins only.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type'
};

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  });
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (request.method !== 'POST') {
    return response({ error: 'Method not allowed' }, 405);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const authorization = request.headers.get('Authorization');
  if (!supabaseUrl || !serviceRoleKey || !authorization) {
    return response({ error: 'Email service is not configured' }, 500);
  }

  const userClient = createClient(supabaseUrl, Deno.env.get('SUPABASE_ANON_KEY') ?? '', {
    global: { headers: { Authorization: authorization } }
  });
  const adminClient = createClient(supabaseUrl, serviceRoleKey);

  const { data: { user: requester }, error: requesterError } = await userClient.auth.getUser();
  if (requesterError || !requester) {
    return response({ error: 'Authentication required' }, 401);
  }

  const { data: requesterProfile, error: profileError } = await adminClient
    .from('users')
    .select('role, is_active, is_archived, approval_status')
    .eq('id', requester.id)
    .single();
  if (profileError || requesterProfile?.role !== 'admin' || !requesterProfile.is_active
      || requesterProfile.is_archived || requesterProfile.approval_status !== 'approved') {
    return response({ error: 'Only active administrators may change emails' }, 403);
  }

  let input: Record<string, unknown>;
  try {
    input = await request.json();
  } catch {
    return response({ error: 'Invalid JSON request body' }, 400);
  }

  const userId = String(input?.user_id || '');
  const email = String(input?.email || '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(userId)) {
    return response({ error: 'User not found' }, 400);
  }
  if (email.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return response({ error: 'Enter a valid email address' }, 400);
  }

  const { data: current, error: currentError } = await adminClient.auth.admin.getUserById(userId);
  if (currentError || !current?.user) {
    return response({ error: 'This user has no login account' }, 404);
  }
  const previousEmail = current.user.email;

  // email_confirm: an admin vouches for the address, so login works at once
  const { error: authError } = await adminClient.auth.admin.updateUserById(userId, { email, email_confirm: true });
  if (authError) {
    return response({ error: authError.message || 'Failed to change the login email' }, 400);
  }

  const { data: profile, error: updateError } = await adminClient
    .from('users')
    .update({ email, updated_at: new Date().toISOString() })
    .eq('id', userId)
    .select('id, email')
    .single();

  if (updateError || !profile) {
    // Keep both emails the same: put the old login email back
    const { error: undoError } = await adminClient.auth.admin.updateUserById(userId, { email: previousEmail, email_confirm: true });
    if (undoError) console.error('Could not restore the login email for user', userId);
    return response({ error: updateError?.message || 'Failed to change the profile email' }, 500);
  }

  await adminClient.from('activity_log').insert({
    user_id: requester.id,
    action: 'change_user_email',
    entity_type: 'user',
    entity_id: userId
  });

  return response({ user: profile });
});
