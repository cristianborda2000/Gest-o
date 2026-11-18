// Isolated browser tests: no requests or writes to the production account.
const seed = {
  setupDone:true,companyProfile:{nome:'ZAMA'},
  financeiro:[
    {id:'income',nome:'Projeto entregue',tipo:'Entrada',responsavel:'Receita',valor:4200,status:'Pago',prazo:'2026-09-02',pagoEm:'2026-09-02'},
    {id:'expense',nome:'Ferramentas e serviços',tipo:'Saída',responsavel:'Sistema',valor:-480.25,status:'Pago',prazo:'2026-09-05',pagoEm:'2026-09-05'},
    {id:'pending',nome:'Conta a receber',tipo:'Entrada',responsavel:'Receita',valor:300,status:'Pendente',prazo:'2026-09-30'}
  ],
  agenda:[{id:'task',nome:'Revisar o financeiro',prazo:'2026-09-29',hora:'14:00',status:'Pendente',valor:5,duracao:45,observacoes:'Conferir pagamentos da semana.'}],
  ideias:[{id:'idea',titulo:'Automatizar cobrança',descricao:'Estudar alternativas para as mensalidades.',categoria:'Financeiro',prioridade:'Alta',etapa:'avaliacao',data:'2026-09-29'}],
  investimentos:[],clientes:[],mensalidades:[],projetos:[],marketing:[],rh:[],gastosFixos:[]
};
function sdk(seed, options = {}) {
  let session={access_token:'test-access-token',user:{id:'test-account',email:'test@example.invalid'}};
  const authListeners = [];
  window.testAuthEvent = (event, user = null) => {
    session = user ? { access_token:`test-token-${user.id}`,user } : null;
    authListeners.forEach(listener => listener(event, session));
  };
  window.addEventListener('storage', event => {
    if (event.key === 'test-auth-event' && event.newValue) {
      const value = JSON.parse(event.newValue); window.testAuthEvent(value.event, value.user);
    }
  });
  window.testDbReads = []; window.testDbWrites = []; window.testRpcCalls = [];
  window.testPendingReads = []; window.testPendingWrites = [];
  window.testPendingSessions = [];
  window.testPendingProjectRpcs = [];
  window.testProjectRpcError = options.projectRpcError || null;
  window.testReleaseProjectRpcs = () => { window.testPendingProjectRpcs.splice(0).forEach(resolve => resolve()); };
  window.testReleaseSessions = () => { window.testPendingSessions.splice(0).forEach(resolve => resolve()); };
  window.testReleaseReads = () => { window.testPendingReads.splice(0).forEach(resolve => resolve()); };
  window.testReleaseWrites = () => { window.testPendingWrites.splice(0).forEach(resolve => resolve()); };
  window.testWorkspaceLists = options.workspaces || null;
  window.testWorkspaceRoster = options.roster || { members: [], invites: [] };
  if(!localStorage.getItem('test-cloud')) localStorage.setItem('test-cloud',JSON.stringify({data:seed,updated_at:'initial'}));
  for (const [id,data] of Object.entries(options.rows || {})) if (!localStorage.getItem(`test-cloud:${id}`)) localStorage.setItem(`test-cloud:${id}`,JSON.stringify({data,updated_at:'initial'}));
  window.supabase={createClient:()=>({
    auth:{getSession:async()=>{
      const snapshot = session;
      if(options.delayInitialSession){options.delayInitialSession=false;await new Promise(resolve=>window.testPendingSessions.push(resolve));}
      return {data:{session:snapshot}};
    },onAuthStateChange(listener){authListeners.push(listener);return {data:{subscription:{unsubscribe(){}}}};},signOut:async()=>{
      window.testAuthEvent('SIGNED_OUT');
      localStorage.setItem('test-auth-event',JSON.stringify({event:'SIGNED_OUT',nonce:Math.random()}));
      return {};
    },updateUser:async()=>({}),resetPasswordForEmail:async()=>({})},
    ...(options.workspaces || options.projects ? {rpc:async(name, params={}) => {
      window.testRpcCalls.push({ name, params });
      if(window.testFailRpc === name) return {error:{message:'Não foi possível atualizar. Tente novamente.'}};
      if(name.startsWith('zama_project')) {
        if(window.testProjectRpcError) return {error:structuredClone(window.testProjectRpcError)};
        const response=await fetch('/__test/projects', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,params,user:session?.user})});
        const result=await response.json();
        if(window.testDelayNextProjectRpc===name){window.testDelayNextProjectRpc='';await new Promise(resolve=>window.testPendingProjectRpcs.push(resolve));}
        return result;
      }
      const own = { owner_id:session.user.id,role:'owner',name:'Minha empresa' };
      if(name==='zama_workspace_list') return {data:structuredClone(window.testWorkspaceLists?.[session.user.id] || [own])};
      if(name==='zama_workspace_roster') return {data:structuredClone(window.testWorkspaceRoster)};
      if(name==='zama_team_ideas_get'||name==='zama_team_ideas_save') {
        const member = params.p_owner===session.user.id || (window.testWorkspaceLists?.[session.user.id] || []).some(space=>space.owner_id===params.p_owner);
        if(!member) return {error:{code:'42501',message:'TEAM_ACCESS_DENIED'}};
        const key=params.p_owner==='test-account'?'test-cloud':`test-cloud:${params.p_owner}`;
        const row=JSON.parse(localStorage.getItem(key));
        if(!row) return {error:{code:'22023',message:'TEAM_UNAVAILABLE'}};
        if(name==='zama_team_ideas_save') {
          if((window.testWorkspaceLists?.[session.user.id] || []).find(space=>space.owner_id===params.p_owner)?.role==='viewer') return {error:{code:'42501',message:'TEAM_ACCESS_DENIED'}};
          if(row.updated_at!==params.p_revision) return {error:{code:'40001',message:'TEAM_CONFLICT'}};
          row.data.ideias=params.p_ideas.map(idea=>({...row.data.ideias.find(old=>old.id===idea.id),...structuredClone(idea)})); row.updated_at=`ideas-${Date.now()}-${Math.random()}`;
          localStorage.setItem(key,JSON.stringify(row));
        }
        const keys=['id','titulo','descricao','categoria','prioridade','data','etapa','arquivada','createdAt','updatedAt'];
        return {data:{ideas:(row.data.ideias||[]).map(idea=>Object.fromEntries(keys.filter(key=>idea[key]!==undefined).map(key=>[key,idea[key]]))),revision:row.updated_at}};
      }
      if(name==='zama_workspace_invite') {
        const invite={id:'invite-1',email:params.p_email,role:params.p_role};
        window.testWorkspaceRoster.invites.push(invite);
        return {data:{...invite,token:'a'.repeat(64),expires_at:'2026-10-06T12:00:00Z'}};
      }
      if(name==='zama_workspace_accept') return {data:options.inviteOwner || 'shared-company'};
      if(name==='zama_workspace_set_role'||name==='zama_workspace_revoke') {
        const member=window.testWorkspaceRoster.members.find(member=>member.user_id===params.p_user);
        if(member) {
          window.testWorkspaceRoster.invites=window.testWorkspaceRoster.invites.filter(invite=>invite.email!==member.email);
          if(name==='zama_workspace_set_role') member.role=params.p_role;
          else window.testWorkspaceRoster.members=window.testWorkspaceRoster.members.filter(item=>item.user_id!==params.p_user);
        }
      }
      if(name==='zama_workspace_cancel_invite') window.testWorkspaceRoster.invites=window.testWorkspaceRoster.invites.filter(invite=>invite.id!==params.p_id);
      return {data:null};
    }} : {}),
    from:()=>{ const filters={};let payload;
      return {select(){return this;},eq(k,v){filters[k]=v;return this;},update(p){payload=p;return this;},insert(p){payload=p;return this;},
        async maybeSingle(){
          if(window.testFailRead && !payload)return {error:{message:'offline'}};
          const userId=filters.user_id || payload?.user_id || session?.user.id;
          const key=userId==='test-account'?'test-cloud':`test-cloud:${userId}`;
          const old=JSON.parse(localStorage.getItem(key));
          if(!payload){
            window.testDbReads.push({userId});
            if(window.testDelayNextRead){window.testDelayNextRead=false;await new Promise(resolve=>window.testPendingReads.push(resolve));}
            return {data:old};
          }
          window.testDbWrites.push({userId,data:structuredClone(payload.data)});
          if(window.testDelayNextWrite){window.testDelayNextWrite=false;await new Promise(resolve=>window.testPendingWrites.push(resolve));}
          if(window.testFailWrite)return {error:{message:'offline'}};
          if(filters.updated_at && old?.updated_at!==filters.updated_at)return {data:null};
          const next={data:payload.data,updated_at:String(Number(localStorage.getItem('test-version')||0)+1)};
          localStorage.setItem('test-version',next.updated_at);localStorage.setItem(key,JSON.stringify(next));
          return {data:{updated_at:next.updated_at}};
        }
      };
    },
    channel:()=>({on(){return this;},subscribe(fn){fn('SUBSCRIBED');return this;}}),removeChannel:async()=>{}
  })};
}
async function mock(page, data = seed, { jarvisVisible = false, projects, templates = [], planningUnavailable = false, collaborationUnavailable = false, phoneUnavailable = false, processesUnavailable = false, commercialAvailable = false, ...sdkOptions } = {}) {
  await page.route('**/api/project-access', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'NOT_CONFIGURED', error: 'Cadastro com senha indisponível neste teste.' }) }));
  if(projects) {
    // This fixture lives in the test process, like the real remote store. It must
    // not put client credentials in browser storage to simulate persistence.
    const projectRows=structuredClone(projects);
    Object.values(projectRows).flat().forEach(row=>{if(!Array.isArray(row.production_lists)) row.production_lists=[{id:'catalog',title:'Catálogo',steps:row.catalog_steps},{id:'onboarding',title:'Estruturação',steps:row.onboarding_steps}].filter(list=>Array.isArray(list.steps)&&list.steps.length);});
    const templateRows=structuredClone(templates);
    const publicProject=row=>Object.fromEntries(Object.entries({client_phone:'',...row,has_password:Boolean(row.password)}).filter(([key])=>!['password','owner_id','payments'].includes(key)));
    const paymentRequests=new Map();
    const commercial=row=>({project_id:row.id,total_cents:row.implementation_total_cents||null,balance_due_date:row.balance_due_date||null,installments:row.implementation_total_cents?['entry','balance'].map(kind=>({kind,amount_cents:kind==='entry'?Math.floor(row.implementation_total_cents/2):Math.ceil(row.implementation_total_cents/2),due_date:kind==='entry'?'2026-09-29':row.balance_due_date,paid_at:row.payments?.[kind]?.paid_on||null,receipt_id:row.payments?.[kind]?.id||null})):[],receipts:Object.values(row.payments||{})});
    await page.route('**/__test/projects',async route=>{
      const {name,params,user}=route.request().postDataJSON();
      const rows=projectRows[params.p_owner] ||= [];
      const own=params.p_owner===user?.id;
      const assigned=row=>own||row.responsible_email===user?.email;
      const error=message=>({error:{message}});
      let result;
      if(name==='zama_projects_list_v3' && planningUnavailable) result={error:{code:'PGRST202',message:'Missing migration'}};
      else if(name==='zama_projects_list_v2'||name==='zama_projects_list_v3') result={data:rows.map(publicProject)};
      else if(name==='zama_project_collaboration_capabilities') result=collaborationUnavailable?{error:{code:'PGRST202',message:'Missing migration'}}:{data:{can_edit:true,shared_creation:true}};
      else if(name==='zama_project_phone_capabilities') result=phoneUnavailable?{error:{code:'PGRST202',message:'Missing migration'}}:{data:{client_phone:true}};
      else if(name==='zama_project_process_capabilities') result=processesUnavailable?{error:{code:'PGRST202',message:'Missing migration'}}:{data:{process_details:true}};
      else if(name==='zama_project_commercial_capabilities') result=commercialAvailable?{data:{enabled:true,can_manage:own}}:{error:{code:'PGRST202',message:'Missing migration'}};
      else if(name==='zama_project_commercial_get') {
        const row=rows.find(item=>item.id===params.p_id);
        result=own&&commercialAvailable&&row?{data:commercial(row)}:{error:{code:'42501',message:'PROJECT_ACCESS_DENIED'}};
      }
      else if(name==='zama_project_payment_record') {
        const row=rows.find(item=>item.id===params.p_id);
        if(!own||!commercialAvailable||!row) result={error:{code:'42501',message:'PROJECT_ACCESS_DENIED'}};
        else if(paymentRequests.has(params.p_request_id)) result=paymentRequests.get(params.p_request_id);
        else if(row.revision!==params.p_revision) result={error:{code:'40001',message:'PROJECT_CONFLICT'}};
        else if(row.payments?.[params.p_installment]) result={error:{code:'22023',message:'PROJECT_PAYMENT_ALREADY_RECORDED'}};
        else {
          const receipt={id:require('node:crypto').randomUUID(),paid_on:params.p_paid_on,amount_cents:params.p_amount_cents};
          (row.payments||={})[params.p_installment]=receipt;row.revision++;
          result={data:{project:publicProject(row),commercial:commercial(row),receipt}};
          paymentRequests.set(params.p_request_id,structuredClone(result));
        }
      }
      else if(name==='zama_project_step_set') {
        const row=rows.find(item=>item.id===params.p_id);
        const list=row?.production_lists?.find(item=>item.id===params.p_list_id),step=list?.steps.find(item=>item.id===params.p_step_id);
        if(!step) result={error:{code:'22023',message:'PROJECT_STEP_NOT_FOUND'}};
        else if(row.revision!==params.p_revision) result={error:{code:'40001',message:'PROJECT_CONFLICT'}};
        else {step.done=params.p_done;if(commercialAvailable){const steps=row.production_lists.flatMap(item=>item.steps);if(steps.length&&steps.every(item=>item.done))row.status='completed';else if(row.status==='completed')row.status='in_progress';}row.revision++;result={data:publicProject(row)};}
      }
      else if(name==='zama_project_templates_list') result={data:templateRows};
      else if(name==='zama_project_template_save') {
        const saved={...structuredClone(params.p_template),id:require('node:crypto').randomUUID(),revision:1}; templateRows.push(saved); result={data:saved};
      } else if(name==='zama_project_template_delete') { const index=templateRows.findIndex(item=>item.id===params.p_id); if(index!==-1) templateRows.splice(index,1); result={data:null}; }
      else if(name==='zama_project_save') {
        const input=params.p_project, old=rows.find(row=>row.id===input.id);
        if(!own&&!old&&collaborationUnavailable) result=error('Acesso não autorizado.');
        else if(old&&input.revision!==old.revision) result={error:{code:'40001',message:'PROJECT_CONFLICT'}};
        else {
          const saved={...old,...structuredClone(input),id:old?.id||require('node:crypto').randomUUID(),revision:(old?.revision||0)+1,created_at:old?.created_at||'2026-09-29T15:00:00Z',updated_at:'2026-09-29T15:00:00Z'};
          if(old) rows.splice(rows.indexOf(old),1,saved); else rows.push(saved);
          result={data:publicProject(saved)};
        }
      } else if(name==='zama_project_secret') {
        const row=rows.find(row=>row.id===params.p_id); result=row&&assigned(row)?{data:row.password||''}:error('Acesso não autorizado.');
      } else if(name==='zama_project_delete') {
        if(!own) result=error('Acesso não autorizado.');
        else {const index=rows.findIndex(row=>row.id===params.p_id);if(index!==-1) rows.splice(index,1);result={data:null};}
      } else result=error('RPC de projeto desconhecida.');
      await route.fulfill({contentType:'application/json',body:JSON.stringify(result)});
    });
    sdkOptions.projects=true;
  }
  await page.clock.install({time:new Date('2026-09-29T12:00:00-03:00')});
  await page.route('**/*.supabase.co/**',route=>route.abort());
  await page.route('**/assets/js/env.js*', route => route.fulfill({contentType:'text/javascript',body:`window.ZAMA_CONFIG = ${JSON.stringify({cloudStateTable:'app_state',supabaseUrl:'https://test.supabase.co',supabaseAnonKey:'fixture-public-key',jarvisVisible})};`}));
  await page.route('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2',route=>route.fulfill({contentType:'text/javascript',body:`(${sdk.toString()})(${JSON.stringify(data)},${JSON.stringify(sdkOptions)})`}));
  await page.goto('/');
}
module.exports={mock,seed};
