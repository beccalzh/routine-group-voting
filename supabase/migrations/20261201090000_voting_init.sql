-- Applied to the invite-bot Supabase project (schema "voting", isolated from its public tables).
create schema if not exists voting;
revoke all on schema voting from anon, authenticated;

create table voting.users (
  id uuid primary key default gen_random_uuid(),
  display_name text not null,
  avatar_url text,
  line_friend boolean not null default false,
  created_at timestamptz not null default now()
);

create table voting.identities (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references voting.users(id) on delete cascade,
  provider text not null check (provider in ('line','instagram','guest')),
  provider_uid text not null,
  created_at timestamptz not null default now(),
  unique (provider, provider_uid)
);
create index on voting.identities(user_id);

create table voting.groups (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 60),
  invite_code text not null unique,
  owner_id uuid not null references voting.users(id),
  join_policy text not null default 'open' check (join_policy in ('open','approval')),
  created_at timestamptz not null default now()
);

create table voting.group_members (
  group_id uuid not null references voting.groups(id) on delete cascade,
  user_id uuid not null references voting.users(id) on delete cascade,
  role text not null default 'member' check (role in ('owner','admin','member')),
  joined_at timestamptz not null default now(),
  primary key (group_id, user_id)
);
create index on voting.group_members(user_id);

create table voting.events (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references voting.groups(id) on delete cascade,
  creator_id uuid not null references voting.users(id),
  slug text not null unique,
  title text not null check (char_length(title) between 1 and 80),
  description text,
  location text,
  starts_at timestamptz,
  vote_deadline timestamptz not null,
  capacity int check (capacity is null or capacity > 0),
  allow_maybe boolean not null default false,
  allow_plus boolean not null default false,
  allow_guest boolean not null default false,
  cancelled boolean not null default false,
  template_of uuid references voting.events(id) on delete set null,
  created_at timestamptz not null default now()
);
create index on voting.events(group_id, vote_deadline);

create table voting.votes (
  event_id uuid not null references voting.events(id) on delete cascade,
  user_id uuid not null references voting.users(id) on delete cascade,
  choice text not null check (choice in ('yes','no','maybe')),
  plus_count int not null default 0 check (plus_count between 0 and 10),
  note text check (note is null or char_length(note) <= 100),
  updated_at timestamptz not null default now(),
  primary key (event_id, user_id)
);
create index on voting.votes(user_id);

create table voting.notifications_log (
  id bigserial primary key,
  event_id uuid not null references voting.events(id) on delete cascade,
  user_id uuid not null references voting.users(id) on delete cascade,
  kind text not null,
  sent_at timestamptz not null default now(),
  unique (event_id, user_id, kind)
);

-- The deadline is enforced in the database, not only in the app.
create or replace function voting.enforce_deadline() returns trigger
language plpgsql set search_path = '' as $$
declare d timestamptz; c boolean;
begin
  select vote_deadline, cancelled into d, c from voting.events where id = new.event_id;
  if c or clock_timestamp() >= d then
    raise exception 'VOTING_CLOSED';
  end if;
  new.updated_at := clock_timestamp();
  return new;
end $$;
create trigger votes_deadline before insert or update on voting.votes
for each row execute function voting.enforce_deadline();

-- Only the Edge Functions (direct DB connection) touch these tables; the Data API never sees them.
alter table voting.users enable row level security;
alter table voting.identities enable row level security;
alter table voting.groups enable row level security;
alter table voting.group_members enable row level security;
alter table voting.events enable row level security;
alter table voting.votes enable row level security;
alter table voting.notifications_log enable row level security;
revoke all on all tables in schema voting from anon, authenticated;
