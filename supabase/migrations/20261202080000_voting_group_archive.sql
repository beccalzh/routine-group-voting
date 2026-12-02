alter table voting.groups add column archived_at timestamptz;
create index on voting.groups(archived_at) where archived_at is not null;
