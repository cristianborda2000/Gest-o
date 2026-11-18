-- Project tools use the same projects and owner-only receipts as the web UI.
-- Requires dot_grants and project_commercial; existing grants are NOT expanded.
begin;
alter table public.dot_api_grants drop constraint if exists dot_api_grants_allowed_tools_check;
alter table public.dot_api_grants add constraint dot_api_grants_allowed_tools_check
 check(cardinality(allowed_tools)>0 and array_position(allowed_tools,null) is null
  and allowed_tools <@ array['list_tasks','get_agenda','search_ideas','create_task','create_agenda_event','save_idea',
   'prepare_expense','record_expense','cancel_agenda_event','list_projects','get_project','create_project',
   'update_project','set_project_step','record_project_payment']::text[]);

create table if not exists zama_private.dot_project_requests (
 owner_id uuid not null references auth.users(id),request_id uuid not null,
 fingerprint text not null,tool text not null,result jsonb not null,
 grant_id uuid not null,created_at timestamptz not null default clock_timestamp(),
 primary key(owner_id,request_id)
);
alter table zama_private.dot_project_requests enable row level security;
alter table zama_private.dot_project_requests force row level security;
revoke all on zama_private.dot_project_requests from public,anon,authenticated,service_role;

create or replace function public.dot_project_call(p_grant_id uuid,p_version integer,p_user_id uuid,p_client_id text,
 p_resource text,p_tool text,p_request_id uuid,p_fingerprint text,p_arguments jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare g public.dot_api_grants; r zama_private.dot_project_requests; p public.zama_projects;
 v_result jsonb; v_project jsonb; v_id uuid; v_args jsonb:=p_arguments;
 v_claim_sub text; v_claims text; v_limit integer; v_query text; v_status text; v_sort text;
begin
 select * into g from public.dot_api_grants where id=p_grant_id for share;
 if not found or g.revoked_at is not null or g.not_before>clock_timestamp() or g.expires_at<=clock_timestamp()
   or g.version is distinct from p_version or g.owner_id is distinct from p_user_id
   or g.client_id is distinct from p_client_id or g.resource is distinct from p_resource
   or p_tool is null or not (p_tool=any(g.allowed_tools))
   or p_tool not in ('list_projects','get_project','create_project','update_project','set_project_step','record_project_payment')
   or not exists(select 1 from auth.users where id=p_user_id and email_confirmed_at is not null) then
   raise exception 'DOT_GRANT_DENIED' using errcode='42501'; end if;
 if p_request_id is null or p_fingerprint is null or p_fingerprint !~ '^[a-f0-9]{64}$'
   or jsonb_typeof(v_args) is distinct from 'object' or octet_length(v_args::text)>65536 then
   raise exception 'DOT_PROJECT_INVALID' using errcode='22023'; end if;
 -- A request's stored result and mutation commit in the same transaction.
 perform pg_advisory_xact_lock(hashtextextended(p_user_id::text||':'||p_request_id::text,0));
 select * into r from zama_private.dot_project_requests where owner_id=p_user_id and request_id=p_request_id;
 if found then
   if r.fingerprint<>p_fingerprint or r.tool<>p_tool then raise exception 'DOT_IDEMPOTENCY_CONFLICT' using errcode='22023'; end if;
   return r.result;
 end if;
 v_claim_sub:=current_setting('request.jwt.claim.sub',true);
 v_claims:=current_setting('request.jwt.claims',true);
 -- Only service_role can call this endpoint. The owner identity is taken from
 -- the locked grant, never from tool arguments; reuse the normal UI ACLs below.
 perform set_config('request.jwt.claim.sub',p_user_id::text,true);
 perform set_config('request.jwt.claims',jsonb_build_object('sub',p_user_id,'role','authenticated')::text,true);
 if not zama_private.project_access(p_user_id,'',true) then raise exception 'PROJECT_ACCESS_DENIED' using errcode='42501'; end if;
 if p_tool='list_projects' then
   if v_args-array['query','status','sort','limit']<>'{}'::jsonb then raise exception 'DOT_PROJECT_INVALID' using errcode='22023'; end if;
   v_query:=coalesce(v_args->>'query',''); v_status:=v_args->>'status'; v_sort:=coalesce(v_args->>'sort','updated');
   v_limit:=coalesce((v_args->>'limit')::integer,50);
   if length(v_query)>254 or v_limit not between 1 and 200 or v_sort not in ('priority','name','updated')
     or (v_status is not null and v_status not in ('planning','in_progress','waiting','completed')) then
     raise exception 'DOT_PROJECT_INVALID' using errcode='22023'; end if;
   select jsonb_build_object('projects',coalesce(jsonb_agg(item),'[]'::jsonb)) into v_result from (
     select zama_private.project_json(q) item from public.zama_projects q where q.owner_id=p_user_id
       and (v_status is null or q.status=v_status)
       and position(lower(v_query) in lower(concat_ws(' ',q.title,q.company_name,q.client_name,q.client_email,q.client_phone)))>0
       order by case when v_sort='name' then lower(q.title) end,
         case when v_sort='priority' then case when q.status='completed' then 1 else 0 end end,
         case when v_sort='priority' then q.due_date end nulls last,q.updated_at desc,q.id limit v_limit
   ) page;
   v_result:=v_result||jsonb_build_object('total',(select count(*) from public.zama_projects q where q.owner_id=p_user_id
       and (v_status is null or q.status=v_status)
       and position(lower(v_query) in lower(concat_ws(' ',q.title,q.company_name,q.client_name,q.client_email,q.client_phone)))>0));
 elsif p_tool='create_project' then
   if v_args-array['company_name','client_email','client_phone','implementation_total_cents','balance_due_date','title']<>'{}'::jsonb
     or not (v_args ?& array['company_name','client_email','client_phone','implementation_total_cents','balance_due_date'])
     or length(btrim(coalesce(v_args->>'company_name','')))=0 or length(btrim(coalesce(v_args->>'client_email','')))=0
     or length(coalesce(v_args->>'client_phone',''))=0 then raise exception 'DOT_PROJECT_INVALID' using errcode='22023'; end if;
   v_project:=public.zama_project_save(p_user_id,v_args||jsonb_build_object(
     'title',coalesce(nullif(v_args->>'title',''),left('Implementação - '||(v_args->>'company_name'),254)),'client_name',v_args->>'company_name'));
   v_id:=(v_project->>'id')::uuid;
   v_result:=jsonb_build_object('project',v_project,'commercial',public.zama_project_commercial_get(p_user_id,v_id));
 else
   if not (v_args ? 'project_id') then raise exception 'DOT_PROJECT_INVALID' using errcode='22023'; end if;
   v_id:=(v_args->>'project_id')::uuid;
   select * into p from public.zama_projects where id=v_id and owner_id=p_user_id;
   if not found then raise exception 'PROJECT_ACCESS_DENIED' using errcode='42501'; end if;
   if p_tool='get_project' then
     if v_args-array['project_id']<>'{}'::jsonb then raise exception 'DOT_PROJECT_INVALID' using errcode='22023'; end if;
     v_result:=jsonb_build_object('project',zama_private.project_json(p),'commercial',public.zama_project_commercial_get(p_user_id,v_id));
   elsif p_tool='update_project' then
     if v_args-array['project_id','revision','company_name','client_email','client_phone','implementation_total_cents','balance_due_date',
       'title','status','due_date','responsible_name']<>'{}'::jsonb then raise exception 'DOT_PROJECT_INVALID' using errcode='22023'; end if;
     v_args:=(v_args-'project_id')||jsonb_build_object('id',v_id);
     if v_args ? 'company_name' then v_args:=v_args||jsonb_build_object('client_name',v_args->>'company_name'); end if;
     v_project:=public.zama_project_save(p_user_id,v_args);
     v_result:=jsonb_build_object('project',v_project,'commercial',public.zama_project_commercial_get(p_user_id,v_id));
   elsif p_tool='set_project_step' then
     if v_args-array['project_id','revision','list_id','step_id','done']<>'{}'::jsonb
       or jsonb_typeof(v_args->'done') is distinct from 'boolean' then raise exception 'DOT_PROJECT_INVALID' using errcode='22023'; end if;
     v_project:=public.zama_project_step_set(p_user_id,v_id,v_args->>'list_id',v_args->>'step_id',(v_args->>'done')::boolean,(v_args->>'revision')::integer);
     v_result:=jsonb_build_object('project',v_project,'commercial',public.zama_project_commercial_get(p_user_id,v_id));
   elsif p_tool='record_project_payment' then
     if v_args-array['project_id','revision','installment','paid_date','method','amount_cents']<>'{}'::jsonb then
       raise exception 'DOT_PROJECT_INVALID' using errcode='22023'; end if;
     v_result:=public.zama_project_payment_record(p_user_id,v_id,v_args->>'installment',(v_args->>'paid_date')::date,p_request_id,
       (v_args->>'revision')::integer,(v_args->>'amount_cents')::bigint,v_args->>'method');
   end if;
 end if;
 perform set_config('request.jwt.claim.sub',coalesce(v_claim_sub,''),true);
 perform set_config('request.jwt.claims',coalesce(v_claims,''),true);
 insert into zama_private.dot_project_requests(owner_id,request_id,fingerprint,tool,result,grant_id)
   values(p_user_id,p_request_id,p_fingerprint,p_tool,v_result,p_grant_id);
 return v_result;
end $$;
revoke all on function public.dot_project_call(uuid,integer,uuid,text,text,text,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.dot_project_call(uuid,integer,uuid,text,text,text,uuid,text,jsonb) to service_role;
notify pgrst,'reload schema';
commit;
