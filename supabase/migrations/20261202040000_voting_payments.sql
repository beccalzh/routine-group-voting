alter table voting.events
  add column fee_amount int check (fee_amount is null or fee_amount between 0 and 1000000),
  add column bank_code text check (bank_code is null or bank_code ~ '^[0-9]{3}$'),
  add column bank_label text check (bank_label is null or char_length(bank_label) <= 40),
  add column bank_account text check (bank_account is null or bank_account ~ '^[0-9-]{6,20}$');

alter table voting.votes
  add column pay_last5 text check (pay_last5 is null or pay_last5 ~ '^[0-9]{5}$'),
  add column pay_reported_at timestamptz,
  add column pay_confirmed boolean not null default false,
  add column pay_confirmed_at timestamptz;

-- The deadline only limits changing the vote itself; payment fields can be updated after it.
create or replace function voting.enforce_deadline() returns trigger
language plpgsql set search_path = '' as $$
declare d timestamptz; c boolean;
begin
  if tg_op = 'UPDATE'
     and new.choice = old.choice
     and new.plus_count = old.plus_count
     and new.note is not distinct from old.note then
    return new;
  end if;
  select vote_deadline, cancelled into d, c from voting.events where id = new.event_id;
  if c or clock_timestamp() >= d then
    raise exception 'VOTING_CLOSED';
  end if;
  new.updated_at := clock_timestamp();
  return new;
end $$;
