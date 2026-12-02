create table voting.date_polls (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references voting.groups(id) on delete cascade,
  creator_id uuid not null references voting.users(id),
  slug text not null unique,
  title text not null check (char_length(title) between 1 and 80),
  description text check (description is null or char_length(description) <= 1000),
  location text check (location is null or char_length(location) <= 120),
  deadline timestamptz,
  closed boolean not null default false,
  created_at timestamptz not null default now()
);
create index on voting.date_polls(group_id);

create table voting.date_options (
  id uuid primary key default gen_random_uuid(),
  poll_id uuid not null references voting.date_polls(id) on delete cascade,
  starts_at timestamptz not null,
  unique (poll_id, starts_at)
);

create table voting.date_votes (
  option_id uuid not null references voting.date_options(id) on delete cascade,
  user_id uuid not null references voting.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (option_id, user_id)
);
create index on voting.date_votes(user_id);

-- remember which date poll an event was created from
alter table voting.events add column from_poll uuid references voting.date_polls(id) on delete set null;

alter table voting.date_polls enable row level security;
alter table voting.date_options enable row level security;
alter table voting.date_votes enable row level security;
revoke all on voting.date_polls, voting.date_options, voting.date_votes from anon, authenticated;
