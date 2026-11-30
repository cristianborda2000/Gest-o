-- Persist the agenda-only profile on the authorization code so exchange and
-- renewal enforce the consent granted to the desktop client.
begin;

alter table public.dot_oauth_codes
 add column agenda_only boolean not null default false,
 add constraint dot_oauth_codes_agenda_only_check
 check (not agenda_only or not (allow_direct_expense or allow_agenda_cancel or allow_projects));

create or replace function public.dot_oauth_exchange(p_code_hash text,p_owner uuid,p_client text,p_resource text,p_redirect text,p_challenge text,p_grant uuid,p_token_hash text,p_direct_enabled boolean default false)
returns boolean language plpgsql security definer set search_path='' as $$
declare c public.dot_oauth_codes%rowtype; family uuid;
begin
 select * into c from public.dot_oauth_codes where code_hash=p_code_hash for update;
 if not found or c.owner_id is distinct from p_owner or c.client_id is distinct from p_client
 or c.resource is distinct from p_resource or c.redirect_uri is distinct from p_redirect
 or c.challenge is distinct from p_challenge then return false; end if;
 if c.used_grant_id is not null then
   select oauth_family_id into family from public.dot_api_grants where id=c.used_grant_id;
   if family is not null then perform public.dot_oauth_revoke_family(family); end if;
   update public.dot_api_grants set revoked_at=clock_timestamp() where id=c.used_grant_id and revoked_at is null;
   return false;
 end if;
 if c.expires_at <= clock_timestamp() then return false; end if;
 insert into public.dot_api_grants(id,owner_id,client_id,resource,token_hash,allowed_tools,expires_at)
 values(p_grant,c.owner_id,c.client_id,c.resource,p_token_hash,
 case when c.agenda_only then array['get_agenda']::text[] else
   array['list_tasks','get_agenda','search_ideas','create_task','create_agenda_event','save_idea','prepare_expense']
   || case when c.allow_direct_expense and p_direct_enabled then array['record_expense']::text[] else array[]::text[] end
   || case when c.allow_agenda_cancel then array['cancel_agenda_event']::text[] else array[]::text[] end
   || case when c.allow_projects then array['list_projects','get_project','create_project','update_project','set_project_step','record_project_payment']::text[] else array[]::text[] end
 end,clock_timestamp()+interval '1 hour');
 update public.dot_oauth_codes set used_grant_id=p_grant where code_hash=p_code_hash;
 return true;
end $$;

revoke all on function public.dot_oauth_exchange(text,uuid,text,text,text,text,uuid,text,boolean) from public,anon,authenticated,service_role;
grant execute on function public.dot_oauth_exchange(text,uuid,text,text,text,text,uuid,text,boolean) to service_role;
commit;
