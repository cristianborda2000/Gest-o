-- Commercial terms and immutable payment receipts for the existing Projects area.
-- Apply after project_processes. No existing project or payment is backfilled.
begin;

alter table public.zama_projects add column if not exists completed_at timestamptz;

create table if not exists zama_private.project_commercial (
  project_id uuid primary key references public.zama_projects(id) on delete restrict,
  owner_id uuid not null references auth.users(id),
  total_cents bigint not null check(total_cents between 2 and 9007199254740991),
  balance_due_date date not null,
  entry_due_date date not null default (clock_timestamp() at time zone 'America/Sao_Paulo')::date,
  created_at timestamptz not null default clock_timestamp()
);
create index if not exists project_commercial_owner_idx on zama_private.project_commercial(owner_id);
create table if not exists zama_private.project_receipts (
  id uuid primary key,
  project_id uuid not null,
  owner_id uuid not null references auth.users(id),
  installment text not null check(installment in ('entry','balance')),
  request_id uuid not null,
  fingerprint text not null,
  snapshot jsonb not null,
  created_at timestamptz not null default clock_timestamp(),
  unique(owner_id,request_id), unique(project_id,installment)
);
create index if not exists project_receipts_owner_idx on zama_private.project_receipts(owner_id);
alter table zama_private.project_commercial enable row level security;
alter table zama_private.project_commercial force row level security;
alter table zama_private.project_receipts enable row level security;
alter table zama_private.project_receipts force row level security;
revoke all on zama_private.project_commercial,zama_private.project_receipts from public,anon,authenticated,service_role;

create or replace function zama_private.project_json(p public.zama_projects)
returns jsonb language sql stable set search_path='' as $$
  select (to_jsonb(p)-'password_cipher'-'owner_id') || jsonb_build_object(
    'has_password',p.password_cipher is not null,
    'production_lists',zama_private.project_lists(p.production_lists,p.catalog_steps,p.onboarding_steps))
    || case when p.owner_id=auth.uid() then coalesce((select jsonb_build_object(
      'implementation_total_cents',c.total_cents,'balance_due_date',c.balance_due_date)
      from zama_private.project_commercial c where c.project_id=p.id and c.owner_id=p.owner_id),'{}'::jsonb)
      else '{}'::jsonb end
$$;

create or replace function zama_private.project_completion_trigger()
returns trigger language plpgsql set search_path='' as $$
declare v_count integer; v_done boolean;
begin
  if new.production_lists is distinct from old.production_lists then
    select count(*),bool_and((s->>'done')::boolean) into v_count,v_done
      from jsonb_array_elements(new.production_lists) l cross join lateral jsonb_array_elements(l->'steps') s;
    if v_count>0 and v_done then
      new.status:='completed'; new.completed_at:=coalesce(old.completed_at,clock_timestamp());
    elsif old.status='completed' then
      new.status:='in_progress'; new.completed_at:=null;
    end if;
  end if;
  if new.status<>'completed' then new.completed_at:=null;
  elsif new.completed_at is null then new.completed_at:=clock_timestamp(); end if;
  return new;
end $$;
drop trigger if exists zama_project_auto_complete on public.zama_projects;
create trigger zama_project_auto_complete before update on public.zama_projects
  for each row execute function zama_private.project_completion_trigger();

create or replace function zama_private.project_default_implementation_lists()
returns jsonb language sql immutable set search_path='' as $$
 select '[{"id":"implementation","title":"Implementação ZAMA","steps":[
 {"id":"contact","label":"Entrar em contato com o cliente","done":false},
 {"id":"store","label":"Criar a loja na ZAMA","done":false},
 {"id":"products","label":"Cadastrar os produtos","done":false},
 {"id":"identity","label":"Criar identidade visual e banners","done":false},
 {"id":"printers","label":"Instalar e configurar as impressoras","done":false}]}]'::jsonb
$$;

create or replace function public.zama_project_commercial_capabilities(p_owner uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
 if p_owner is null or not zama_private.project_access(p_owner,'',true) then
   raise exception 'PROJECT_ACCESS_DENIED' using errcode='42501'; end if;
 return jsonb_build_object('enabled',true,'can_manage',auth.uid()=p_owner);
end $$;

create or replace function public.zama_project_commercial_get(p_owner uuid,p_id uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare c zama_private.project_commercial; e jsonb; b jsonb;
begin
 if p_owner is null or auth.uid() is distinct from p_owner or not zama_private.project_access(p_owner,'',true) then
   raise exception 'PROJECT_ACCESS_DENIED' using errcode='42501'; end if;
 if not exists(select 1 from public.zama_projects where owner_id=p_owner and id=p_id) then
   raise exception 'PROJECT_ACCESS_DENIED' using errcode='42501'; end if;
 select * into c from zama_private.project_commercial where project_id=p_id and owner_id=p_owner;
 if not found then return null; end if;
 select snapshot into e from zama_private.project_receipts where project_id=p_id and installment='entry';
 select snapshot into b from zama_private.project_receipts where project_id=p_id and installment='balance';
 return jsonb_build_object('project_id',p_id,'total_cents',c.total_cents,'balance_due_date',c.balance_due_date,
   'installments',jsonb_build_array(
     jsonb_build_object('kind','entry','amount_cents',c.total_cents/2,'due_date',c.entry_due_date,'paid_at',e->>'paid_on','receipt_id',e->>'id'),
     jsonb_build_object('kind','balance','amount_cents',c.total_cents-c.total_cents/2,'due_date',c.balance_due_date,'paid_at',b->>'paid_on','receipt_id',b->>'id')),
   'receipts',(select coalesce(jsonb_agg(snapshot order by created_at,id),'[]'::jsonb) from zama_private.project_receipts where project_id=p_id));
end $$;

-- Every accounting write reconciles the two managed rows from their source of
-- truth. Even an old browser or a direct app_state PATCH cannot erase a receipt
-- or change the amount/status of a linked project installment.
create or replace function zama_private.project_finance_guard()
returns trigger language plpgsql security definer set search_path='' as $$
declare v_rows jsonb; v_project record; v_kind text; v_amount bigint; v_receipt jsonb; v_row jsonb;
begin
 if jsonb_typeof(new.data) is distinct from 'object' then
   if exists(select 1 from zama_private.project_commercial where owner_id=new.user_id) then
     raise exception 'PROJECT_FINANCE_INVALID' using errcode='22023'; end if;
   return new;
 end if;
 v_rows:=coalesce(new.data->'financeiro','[]'::jsonb);
 if jsonb_typeof(v_rows)<>'array' then
   if exists(select 1 from zama_private.project_commercial where owner_id=new.user_id) then
     raise exception 'PROJECT_FINANCE_INVALID' using errcode='22023'; end if;
   return new;
 end if;
 if not exists(select 1 from zama_private.project_commercial where owner_id=new.user_id)
   and not exists(select 1 from jsonb_array_elements(v_rows) r where r->>'source'='project' or r->>'id' like 'project:%') then return new; end if;
 select coalesce(jsonb_agg(r order by ord),'[]'::jsonb) into v_rows
   from jsonb_array_elements(v_rows) with ordinality t(r,ord)
   where coalesce(r->>'source','')<>'project' and coalesce(r->>'id','') not like 'project:%';
 for v_project in select c.*,p.company_name,p.client_name from zama_private.project_commercial c
   join public.zama_projects p on p.id=c.project_id and p.owner_id=c.owner_id
   where c.owner_id=new.user_id order by c.created_at,c.project_id loop
   foreach v_kind in array array['entry','balance'] loop
     v_amount:=case when v_kind='entry' then v_project.total_cents/2 else v_project.total_cents-v_project.total_cents/2 end;
     select snapshot into v_receipt from zama_private.project_receipts where project_id=v_project.project_id and installment=v_kind;
     v_row:=jsonb_build_object('id','project:'||v_project.project_id::text||':'||v_kind,
       'nome','Implementação - '||coalesce(nullif(v_project.company_name,''),v_project.client_name)||case when v_kind='entry' then ' - Entrada (50%)' else ' - Saldo (50%)' end,
       'categoria','Implementação ZAMA','tipo','Entrada','valor',v_amount::numeric/100,'valorCentavos',v_amount,
       'status',case when v_receipt is null then 'Pendente' else 'Recebido' end,
       'data',v_project.entry_due_date,'prazo',case when v_kind='entry' then v_project.entry_due_date else v_project.balance_due_date end,
       'source','project','projectId',v_project.project_id,'installment',v_kind);
     if v_receipt is not null then v_row:=v_row||jsonb_build_object('pagoEm',v_receipt->>'paid_on','receiptId',v_receipt->>'id'); end if;
     v_rows:=v_rows||jsonb_build_array(v_row);
   end loop;
 end loop;
 new.data:=jsonb_set(new.data,'{financeiro}',v_rows);
 return new;
end $$;
revoke all on function zama_private.project_finance_guard() from public,anon,authenticated,service_role;
drop trigger if exists zama_project_finance_guard on public.app_state;
create trigger zama_project_finance_guard before insert or update of data on public.app_state
 for each row execute function zama_private.project_finance_guard();

create or replace function zama_private.project_sync_finance(p_owner uuid,p_id uuid)
returns void language plpgsql set search_path='' as $$
declare v_state jsonb; v_rows jsonb; p public.zama_projects; c zama_private.project_commercial;
 v_kind text; v_id text; v_amount bigint; v_due date; v_receipt jsonb; v_row jsonb;
begin
 select * into c from zama_private.project_commercial where project_id=p_id and owner_id=p_owner;
 if not found then return; end if;
 select * into p from public.zama_projects where id=p_id and owner_id=p_owner;
 select data into v_state from public.app_state where user_id=p_owner for update;
 if not found then raise exception 'PROJECT_FINANCE_UNAVAILABLE' using errcode='22023'; end if;
 v_rows:=coalesce(v_state->'financeiro','[]'::jsonb);
 if jsonb_typeof(v_rows)<>'array' then raise exception 'PROJECT_FINANCE_INVALID' using errcode='22023'; end if;
 foreach v_kind in array array['entry','balance'] loop
   v_id:='project:'||p_id::text||':'||v_kind;
   v_amount:=case when v_kind='entry' then c.total_cents/2 else c.total_cents-c.total_cents/2 end;
   v_due:=case when v_kind='entry' then c.entry_due_date else c.balance_due_date end;
   select snapshot into v_receipt from zama_private.project_receipts where project_id=p_id and installment=v_kind;
   select coalesce(jsonb_agg(row order by ord),'[]'::jsonb) into v_rows
     from jsonb_array_elements(v_rows) with ordinality t(row,ord)
     where row->>'id'<>v_id or row->>'id' is null;
   v_row:=jsonb_build_object('id',v_id,'nome','Implementação - '||coalesce(nullif(p.company_name,''),p.client_name)||case when v_kind='entry' then ' - Entrada (50%)' else ' - Saldo (50%)' end,
     'categoria','Implementação ZAMA','tipo','Entrada','valor',v_amount::numeric/100,'valorCentavos',v_amount,
     'status',case when v_receipt is null then 'Pendente' else 'Recebido' end,
     'data',c.entry_due_date,'prazo',v_due,'source','project','projectId',p_id,'installment',v_kind);
   if v_receipt is not null then v_row:=v_row||jsonb_build_object('pagoEm',v_receipt->>'paid_on','receiptId',v_receipt->>'id'); end if;
   v_rows:=v_rows||jsonb_build_array(v_row);
 end loop;
 update public.app_state set data=jsonb_set(v_state,'{financeiro}',v_rows),updated_at=clock_timestamp() where user_id=p_owner;
end $$;

-- The existing save implementation is installed below as a private helper.
-- It retains all project ACL, credential, merge and optimistic revision checks.

create or replace function zama_private.project_save_base(p_owner uuid,p_project jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_old public.zama_projects; v_saved public.zama_projects; v_data jsonb; v_id uuid;
  v_field text; v_steps jsonb; v_new boolean; v_cipher bytea;
  v_lists jsonb; v_legacy_id text; v_legacy_title text;
begin
  if p_owner is null or not zama_private.project_access(p_owner,'',true) then
    raise exception 'PROJECT_ACCESS_DENIED' using errcode='42501';
  end if;
  if p_project is null or jsonb_typeof(p_project)<>'object' or octet_length(p_project::text)>4194304 then
    raise exception 'PROJECT_INVALID_DATA' using errcode='22023';
  end if;
  -- Even an empty password is a credential change; only the owner can send it.
  if p_owner<>auth.uid() and p_project ? 'password' then
    raise exception 'PROJECT_ACCESS_DENIED' using errcode='42501';
  end if;
  v_id := coalesce(nullif(p_project->>'id','')::uuid,gen_random_uuid());
  select * into v_old from public.zama_projects where id=v_id and owner_id=p_owner for update;
  v_new := not found;
  if v_new then
    if coalesce(p_project->>'revision','0')<>'0' then raise exception 'PROJECT_CONFLICT' using errcode='40001'; end if;
    v_data := jsonb_build_object('title','','client_name','','client_phone','','company_name','','client_email','','access_url','',
      'responsible_email','','responsible_name','','status','planning','due_date',null,'notes','','catalog_steps','[]'::jsonb,'onboarding_steps','[]'::jsonb,'production_lists','[]'::jsonb);
  else
    if p_project->>'revision' is distinct from v_old.revision::text then
      raise exception 'PROJECT_CONFLICT' using errcode='40001';
    end if;
    v_data := zama_private.project_json(v_old);
  end if;
  v_data := v_data || p_project;
  foreach v_field in array array['title','client_name','client_phone','company_name','client_email','access_url','responsible_email','responsible_name','status','notes'] loop
    if jsonb_typeof(v_data->v_field) is distinct from 'string'
      or length(v_data->>v_field)>(case when v_field='notes' then 20000 when v_field='access_url' then 2048 else 254 end) then
      raise exception 'PROJECT_INVALID_FIELD: %',v_field using errcode='22023';
    end if;
  end loop;
  foreach v_field in array array['title','client_name'] loop
    v_data := jsonb_set(v_data,array[v_field],to_jsonb(regexp_replace(v_data->>v_field,'^[[:space:]]+|[[:space:]]+$','','g')));
    if length(v_data->>v_field)=0 then
      raise exception 'PROJECT_INVALID_FIELD: %',v_field using errcode='22023';
    end if;
  end loop;
  if v_data->>'client_phone'<>'' and v_data->>'client_phone' !~ '^[1-9][0-9]{7,14}$' then
    raise exception 'PROJECT_INVALID_PHONE' using errcode='22023';
  end if;
  if v_data->>'status' not in ('planning','in_progress','waiting','completed') then
    raise exception 'PROJECT_INVALID_DATA' using errcode='22023';
  end if;
  foreach v_field in array array['responsible_email','client_email'] loop
    v_data := jsonb_set(v_data,array[v_field],to_jsonb(lower(btrim(v_data->>v_field))));
    if v_data->>v_field<>'' and v_data->>v_field !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then
      raise exception 'PROJECT_INVALID_EMAIL' using errcode='22023';
    end if;
  end loop;
  -- Changing an assignment on a protected project could grant the editor its
  -- secret. Keep this one field owner-only while a stored password exists.
  if not v_new and p_owner<>auth.uid() and v_old.password_cipher is not null
    and v_data->>'responsible_email' is distinct from v_old.responsible_email then
    raise exception 'PROJECT_ACCESS_DENIED' using errcode='42501';
  end if;
  if v_data->>'access_url'<>'' and v_data->>'access_url' !~* '^https?://[^[:space:]]+$' then
    raise exception 'PROJECT_INVALID_URL' using errcode='22023';
  end if;
  if v_data->>'due_date' is not null and v_data->>'due_date'<>'' and v_data->>'due_date' !~ '^\d{4}-\d{2}-\d{2}$' then
    raise exception 'PROJECT_INVALID_DATE' using errcode='22023';
  end if;
  foreach v_field in array array['catalog_steps','onboarding_steps'] loop
    perform zama_private.project_validate_steps(v_data->v_field);
  end loop;
  v_lists := v_data->'production_lists';
  if not (p_project ? 'production_lists') then
    -- Legacy clients can edit their lists without replacing custom lists.
    foreach v_field in array array['catalog_steps','onboarding_steps'] loop
      if p_project ? v_field then
        v_legacy_id := case when v_field='catalog_steps' then 'catalog' else 'onboarding' end;
        v_legacy_title := case when v_field='catalog_steps' then 'Catálogo' else 'Estruturação' end;
        v_steps := v_data->v_field;
        if exists(select 1 from jsonb_array_elements(v_lists) l where l->>'id'=v_legacy_id) then
          select coalesce(jsonb_agg(case when l->>'id'=v_legacy_id then jsonb_set(l,'{steps}',v_steps) else l end order by ord),'[]'::jsonb)
            into v_lists from jsonb_array_elements(v_lists) with ordinality as t(l,ord);
        elsif jsonb_array_length(v_steps)>0 then
          v_lists := v_lists || jsonb_build_array(jsonb_build_object('id',v_legacy_id,'title',v_legacy_title,'steps',v_steps));
        end if;
      end if;
    end loop;
  end if;
  perform zama_private.project_validate_lists(v_lists);
  -- Preserve omitted dates from old clients; explicit JSON null clears a date.
  v_lists := zama_private.project_preserve_step_dates(v_lists,coalesce(v_old.production_lists,'[]'::jsonb));
  v_data := jsonb_set(v_data,'{production_lists}',v_lists);
  foreach v_field in array array['catalog_steps','onboarding_steps'] loop
    v_legacy_id := case when v_field='catalog_steps' then 'catalog' else 'onboarding' end;
    select l->'steps' into v_steps from jsonb_array_elements(v_lists) l where l->>'id'=v_legacy_id;
    v_data := jsonb_set(v_data,array[v_field],coalesce(v_steps,'[]'::jsonb));
  end loop;
  v_cipher := v_old.password_cipher;
  if p_project ? 'password' then
    if jsonb_typeof(p_project->'password') is distinct from 'string' or length(p_project->>'password')>4096 then
      raise exception 'PROJECT_INVALID_PASSWORD' using errcode='22023';
    end if;
    v_cipher := case when p_project->>'password'='' then null else zama_private.project_encrypt(p_project->>'password') end;
  end if;
  if v_new then
    insert into public.zama_projects(id,owner_id,title) values(v_id,p_owner,v_data->>'title');
  end if;
  update public.zama_projects set
    title=btrim(v_data->>'title'),client_name=v_data->>'client_name',company_name=v_data->>'company_name',
    client_phone=v_data->>'client_phone',client_email=v_data->>'client_email',access_url=v_data->>'access_url',responsible_email=v_data->>'responsible_email',
    responsible_name=v_data->>'responsible_name',status=v_data->>'status',due_date=nullif(v_data->>'due_date','')::date,
    notes=v_data->>'notes',catalog_steps=v_data->'catalog_steps',onboarding_steps=v_data->'onboarding_steps',
    production_lists=v_data->'production_lists',
    password_cipher=v_cipher,revision=case when v_new then 1 else v_old.revision+1 end,updated_at=clock_timestamp()
  where id=v_id and owner_id=p_owner returning * into v_saved;
  return zama_private.project_json(v_saved);
end $$;

create or replace function public.zama_project_save(p_owner uuid,p_project jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_saved jsonb; v_input jsonb:=p_project; c zama_private.project_commercial;
 v_total bigint; v_due date; v_project_id uuid; v_has_terms boolean;
begin
 v_has_terms:=p_project ?| array['implementation_total_cents','balance_due_date'];
 if v_has_terms then
   if p_owner is null or auth.uid() is distinct from p_owner or not zama_private.project_access(p_owner,'',true) then
     raise exception 'PROJECT_ACCESS_DENIED' using errcode='42501'; end if;
   if p_project ? 'implementation_total_cents' and (jsonb_typeof(p_project->'implementation_total_cents') is distinct from 'number'
     or p_project->>'implementation_total_cents' !~ '^[0-9]+$') then raise exception 'PROJECT_INVALID_AMOUNT' using errcode='22023'; end if;
   if p_project ? 'balance_due_date' and (jsonb_typeof(p_project->'balance_due_date') is distinct from 'string'
     or p_project->>'balance_due_date' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$') then raise exception 'PROJECT_INVALID_DATE' using errcode='22023'; end if;
   if nullif(p_project->>'id','') is not null then
     -- Serialize amount validation with receipts before inspecting commercial
     -- terms. The base save reuses this lock and checks the same revision.
     perform 1 from public.zama_projects where id=(p_project->>'id')::uuid and owner_id=p_owner for update;
     select * into c from zama_private.project_commercial where project_id=(p_project->>'id')::uuid and owner_id=p_owner;
   end if;
   begin
     v_total:=coalesce((p_project->>'implementation_total_cents')::bigint,c.total_cents);
     v_due:=coalesce((p_project->>'balance_due_date')::date,c.balance_due_date);
   exception when numeric_value_out_of_range or datetime_field_overflow or invalid_datetime_format then
     raise exception 'PROJECT_INVALID_TERMS' using errcode='22023';
   end;
   if v_total is null or v_total not between 2 and 9007199254740991 or v_due is null then
     raise exception 'PROJECT_INVALID_TERMS' using errcode='22023'; end if;
   if c.project_id is not null and c.total_cents<>v_total and exists(select 1 from zama_private.project_receipts where project_id=c.project_id) then
     raise exception 'PROJECT_AMOUNT_LOCKED' using errcode='22023'; end if;
   if nullif(p_project->>'id','') is null and not (p_project ? 'production_lists') then
     v_input:=v_input||jsonb_build_object('production_lists',zama_private.project_default_implementation_lists());
   end if;
 end if;
 v_saved:=zama_private.project_save_base(p_owner,v_input-array['implementation_total_cents','balance_due_date']);
 v_project_id:=(v_saved->>'id')::uuid;
 if v_has_terms or exists(select 1 from zama_private.project_commercial where project_id=v_project_id) then
   if btrim(coalesce(v_saved->>'company_name',''))='' or btrim(coalesce(v_saved->>'client_email',''))=''
     or btrim(coalesce(v_saved->>'client_phone',''))='' then
     raise exception 'PROJECT_CLIENT_REQUIRED' using errcode='22023'; end if;
 end if;
 if v_has_terms then
   insert into zama_private.project_commercial(project_id,owner_id,total_cents,balance_due_date)
     values(v_project_id,p_owner,v_total,v_due)
     on conflict(project_id) do update set total_cents=excluded.total_cents,balance_due_date=excluded.balance_due_date;
 end if;
 -- Only the owner can update private finance. Team checklist changes do not
 -- touch private accounting state, and cannot influence receipt amounts.
 if auth.uid()=p_owner then perform zama_private.project_sync_finance(p_owner,v_project_id); end if;
 select zama_private.project_json(p) into v_saved from public.zama_projects p where p.id=v_project_id and p.owner_id=p_owner;
 return v_saved;
end $$;

create or replace function public.zama_project_receipt_get(p_owner uuid,p_receipt_id uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
 if p_owner is null or auth.uid() is distinct from p_owner or not zama_private.project_access(p_owner,'',true) then
   raise exception 'PROJECT_ACCESS_DENIED' using errcode='42501'; end if;
 select snapshot into result from zama_private.project_receipts where owner_id=p_owner and id=p_receipt_id;
 if not found then raise exception 'PROJECT_RECEIPT_NOT_FOUND' using errcode='22023'; end if;
 return result;
end $$;

create or replace function public.zama_project_payment_record(p_owner uuid,p_id uuid,p_installment text,p_paid_on date,
 p_request_id uuid,p_revision integer,p_amount_cents bigint,p_method text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare p public.zama_projects; c zama_private.project_commercial; r zama_private.project_receipts;
 v_fingerprint text; v_receipt jsonb; v_id uuid; v_amount bigint; v_remaining bigint;
begin
 if p_owner is null or auth.uid() is distinct from p_owner or not zama_private.project_access(p_owner,'',true) then
   raise exception 'PROJECT_ACCESS_DENIED' using errcode='42501'; end if;
 if p_request_id is null or p_installment is null or p_installment not in ('entry','balance') or p_paid_on is null
   or p_paid_on>(clock_timestamp() at time zone 'America/Sao_Paulo')::date or p_amount_cents is null
   or length(coalesce(p_method,''))>100 then raise exception 'PROJECT_INVALID_PAYMENT' using errcode='22023'; end if;
 -- Serialize same-owner request IDs across different projects as well.
 perform pg_advisory_xact_lock(hashtextextended(p_owner::text||':'||p_request_id::text,0));
 v_fingerprint:=jsonb_build_array(p_id,p_installment,p_paid_on,p_amount_cents,p_method)::text;
 select * into r from zama_private.project_receipts where owner_id=p_owner and request_id=p_request_id;
 if found then
   if r.fingerprint<>v_fingerprint then raise exception 'PROJECT_REQUEST_CONFLICT' using errcode='22023'; end if;
   select * into p from public.zama_projects where id=p_id and owner_id=p_owner;
   return jsonb_build_object('project',zama_private.project_json(p),'commercial',public.zama_project_commercial_get(p_owner,p_id),'receipt',r.snapshot);
 end if;
 select * into p from public.zama_projects where id=p_id and owner_id=p_owner for update;
 if not found then raise exception 'PROJECT_ACCESS_DENIED' using errcode='42501'; end if;
 if p_revision is distinct from p.revision then raise exception 'PROJECT_CONFLICT' using errcode='40001'; end if;
 select * into c from zama_private.project_commercial where project_id=p_id and owner_id=p_owner;
 if not found then raise exception 'PROJECT_TERMS_REQUIRED' using errcode='22023'; end if;
 if exists(select 1 from zama_private.project_receipts where project_id=p_id and installment=p_installment) then
   raise exception 'PROJECT_PAYMENT_ALREADY_RECORDED' using errcode='22023'; end if;
 if p_installment='balance' and not exists(select 1 from zama_private.project_receipts where project_id=p_id and installment='entry') then
   raise exception 'PROJECT_ENTRY_REQUIRED' using errcode='22023'; end if;
 v_amount:=case when p_installment='entry' then c.total_cents/2 else c.total_cents-c.total_cents/2 end;
 if p_amount_cents<>v_amount then raise exception 'PROJECT_PAYMENT_AMOUNT_MISMATCH' using errcode='22023'; end if;
 select c.total_cents-v_amount-coalesce(sum((snapshot->>'amount_cents')::bigint),0) into v_remaining
   from zama_private.project_receipts where project_id=p_id;
 v_id:=gen_random_uuid();
 v_receipt:=jsonb_build_object('id',v_id,'number','ZAMA-'||to_char(p_paid_on,'YYYY')||'-'||upper(replace(v_id::text,'-','')),
   'project_id',p_id,'installment',p_installment,'amount_cents',v_amount,'total_cents',c.total_cents,
   'remaining_cents',v_remaining,'paid_on',p_paid_on,'method',coalesce(nullif(btrim(p_method),''),'Não informado'),
   'issued_at',clock_timestamp(),'balance_due_date',c.balance_due_date,'service','Implementação ZAMA',
   'issuer',jsonb_build_object('brand','ZAMA','legal_name','67.737.649 Christian Winquer Zamatelo Begazo','cnpj','67.737.649/0001-60',
     'address','Rua Doutor Pedro Arbues, 68, andar 2 - Luz, São Paulo/SP','postal_code','01105-030'),
   'customer',jsonb_build_object('company_name',coalesce(nullif(p.company_name,''),p.client_name),'email',p.client_email,'phone',p.client_phone));
 insert into zama_private.project_receipts(id,project_id,owner_id,installment,request_id,fingerprint,snapshot)
   values(v_id,p_id,p_owner,p_installment,p_request_id,v_fingerprint,v_receipt);
 update public.zama_projects set revision=revision+1,updated_at=clock_timestamp() where id=p_id returning * into p;
 perform zama_private.project_sync_finance(p_owner,p_id);
 return jsonb_build_object('project',zama_private.project_json(p),'commercial',public.zama_project_commercial_get(p_owner,p_id),'receipt',v_receipt);
end $$;

revoke all on function zama_private.project_json(public.zama_projects),zama_private.project_completion_trigger(),
 zama_private.project_default_implementation_lists(),zama_private.project_sync_finance(uuid,uuid),
 zama_private.project_save_base(uuid,jsonb) from public,anon,authenticated,service_role;
revoke all on function public.zama_project_save(uuid,jsonb),public.zama_project_commercial_capabilities(uuid),
 public.zama_project_commercial_get(uuid,uuid),public.zama_project_receipt_get(uuid,uuid),
 public.zama_project_payment_record(uuid,uuid,text,date,uuid,integer,bigint,text) from public,anon,service_role;
grant execute on function public.zama_project_save(uuid,jsonb),public.zama_project_commercial_capabilities(uuid),
 public.zama_project_commercial_get(uuid,uuid),public.zama_project_receipt_get(uuid,uuid),
 public.zama_project_payment_record(uuid,uuid,text,date,uuid,integer,bigint,text) to authenticated;
notify pgrst,'reload schema';
commit;
