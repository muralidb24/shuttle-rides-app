-- App Review demo community.
--
-- Apple and Google reviewers can't open a magic-link email, so they sign in
-- with a password-protected demo account (Login screen -> "Sign in with a
-- password"). This script builds a self-contained sample community around
-- two demo accounts so the reviewer can see the whole app working, without
-- touching - or notifying - any real neighbor.
--
-- ONE-TIME SETUP
--   1. Supabase dashboard -> Authentication -> Users -> Add user ->
--      "Create new user". Tick "Auto Confirm User". Create both:
--         review.demo@postalcolony.com    (give it a strong password; this is
--                                          the one you hand to the reviewers)
--         neighbor.demo@postalcolony.com  (any strong password; nobody signs in
--                                          as this one)
--      These addresses never receive mail - sign-in is by password - and both
--      profiles below have email notifications switched off.
--   2. Run this whole file in the SQL editor (it runs with full privileges,
--      so it bypasses row-level security on purpose).
--   3. In App Store Connect (App Review Information -> Sign-in required) and
--      Play Console (App content -> App access), enter:
--         email:    review.demo@postalcolony.com
--         password: <the one you chose>
--      and mention it opens an already-joined sample community "App Review
--      Demo" (join code REVIEWDEMO) with a ride request to respond to and a
--      ride already committed to. Calendar sync is optional (it needs a
--      calendar link a reviewer won't have).
--
-- RE-RUNNING: safe any time - do it just before each submission. It refreshes
-- the sample rides (they expire after their date passes). If a reviewer used "Delete my account" on
-- the demo login, that deletes the auth user too - recreate it in step 1
-- first, then run this file again.

do $$
declare
  v_reviewer uuid;
  v_neighbor uuid;
  v_community uuid;
  v_airport uuid;
  v_station uuid;
  v_request uuid;
  v_committed uuid;
begin
  select id into v_reviewer from auth.users where email = 'review.demo@postalcolony.com';
  select id into v_neighbor from auth.users where email = 'neighbor.demo@postalcolony.com';
  if v_reviewer is null or v_neighbor is null then
    raise exception 'Create both demo users under Authentication > Users first (see the steps at the top of this file).';
  end if;

  select id into v_community from communities where upper(join_code) = 'REVIEWDEMO';
  if v_community is null then
    insert into communities (name, join_code, created_by)
    values ('App Review Demo', 'REVIEWDEMO', v_reviewer)
    returning id into v_community;
  end if;

  insert into destinations (community_id, name)
  values (v_community, 'Airport Shuttle Stop'), (v_community, 'Train Station')
  on conflict (community_id, name) do nothing;

  select id into v_airport from destinations where community_id = v_community and name = 'Airport Shuttle Stop';
  select id into v_station from destinations where community_id = v_community and name = 'Train Station';

  insert into profiles
    (id, email, full_name, community_id, role, terms_accepted_at, email_notifications_enabled, default_destination_id)
  values
    (v_reviewer, 'review.demo@postalcolony.com', 'Alex Reviewer', v_community, 'admin', now(), false, v_airport),
    (v_neighbor, 'neighbor.demo@postalcolony.com', 'Sam Neighbor', v_community, 'admin', now(), false, v_airport)
  on conflict (id) do nothing;

  -- Sample rides, 30 days out (a request is deleted automatically an hour
  -- after its pickup time passes, so a near date could vanish mid-review -
  -- re-run this file just before each submission to keep them fresh).
  -- Replace any earlier sample requests first.
  delete from ride_requests where requester_id = v_neighbor;

  -- 1. An open request from the neighbor with a pending ask for the
  --    reviewer: gives the reviewer something to accept or decline.
  insert into ride_requests (requester_id, direction, shuttle_date, shuttle_time, destination_id, status)
  values (v_neighbor, 'to_shuttle', current_date + 30, '09:30', v_airport, 'open')
  returning id into v_request;

  insert into ride_offers (ride_request_id, driver_id, status)
  values (v_request, v_reviewer, 'pending');

  -- 2. A ride the reviewer has already committed to give: so their
  --    committed-rides list isn't empty and they can try cancelling it.
  insert into ride_requests (requester_id, direction, shuttle_date, shuttle_time, destination_id, status)
  values (v_neighbor, 'from_shuttle', current_date + 31, '14:00', v_station, 'matched')
  returning id into v_committed;

  insert into ride_offers (ride_request_id, driver_id, status, responded_at)
  values (v_committed, v_reviewer, 'accepted', now());
end;
$$;
