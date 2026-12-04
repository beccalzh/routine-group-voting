-- Who may create events / date polls in a group: everyone, or only the owner and co-hosts (admins).
alter table voting.groups add column create_policy text not null default 'all'
  check (create_policy in ('all', 'admins'));
