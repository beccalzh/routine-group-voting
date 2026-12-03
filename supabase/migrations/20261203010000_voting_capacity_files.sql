-- events.capacity already exists (init migration); this adds files + capacity enforcement.

-- Cover image (主視覺) and attachments for events, stored in the private "voting-files" bucket.
create table voting.event_files (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references voting.events(id) on delete cascade,
  kind text not null check (kind in ('cover', 'attachment')),
  path text not null unique,
  name text not null check (char_length(name) between 1 and 200),
  mime text,
  size int not null check (size >= 0),
  created_at timestamptz not null default now()
);
create index on voting.event_files(event_id);
create unique index event_files_one_cover on voting.event_files(event_id) where kind = 'cover';
alter table voting.event_files enable row level security;
revoke all on voting.event_files from anon, authenticated;

insert into storage.buckets (id, name, public, file_size_limit)
values ('voting-files', 'voting-files', false, 10485760)
on conflict (id) do nothing;

-- Capacity check inside the vote trigger, with the event row locked so two people can't take the last seat.
create or replace function voting.enforce_deadline() returns trigger
language plpgsql set search_path = '' as $$
declare d timestamptz; c boolean; cap int; taken int;
begin
  if tg_op = 'UPDATE'
     and new.choice = old.choice
     and new.plus_count = old.plus_count
     and new.note is not distinct from old.note then
    return new;
  end if;
  select vote_deadline, cancelled, capacity into d, c, cap from voting.events where id = new.event_id for update;
  if c or clock_timestamp() >= d then
    raise exception 'VOTING_CLOSED';
  end if;
  if cap is not null and new.choice = 'yes' then
    select coalesce(sum(1 + plus_count), 0) into taken from voting.votes
      where event_id = new.event_id and choice = 'yes' and user_id <> new.user_id;
    if taken + 1 + new.plus_count > cap then
      raise exception 'EVENT_FULL';
    end if;
  end if;
  new.updated_at := clock_timestamp();
  return new;
end $$;
