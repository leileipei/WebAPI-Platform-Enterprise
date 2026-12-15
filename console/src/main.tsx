import { Component, lazy, Suspense, type ReactNode } from 'react'
import { ChangePassword } from './pages/ChangePassword'
import { passwordRoute } from './auth/password-state.mjs'
import { apiRoute } from './comparisons/model.mjs'
import { SsoComplete } from './pages/SsoComplete'
import { settingsShellAuthorityKey } from './settings/state.mjs'
import { createRoot } from 'react-dom/client'
import { SessionProvider, useSession } from './auth/SessionProvider'
import { Login } from './pages/Login'
import { Shell, usePath } from './Shell'
import { Coverage } from './pages/Coverage'
import './styles/tokens.css'

const ReleasePipelineRuns = lazy(() => import('./pages/ReleasePipelineRuns').then(m => ({ default: m.ReleasePipelineRuns })))
const ReleasePipelineRunDetail = lazy(() => import('./pages/ReleasePipelineRunDetail').then(m => ({ default: m.ReleasePipelineRunDetail })))
const ReleasePipelineStageDetail = lazy(() => import('./pages/ReleasePipelineStageDetail').then(m => ({ default: m.ReleasePipelineStageDetail })))
const ReleasePipelines = lazy(() => import('./pages/ReleasePipelines').then(m => ({ default: m.ReleasePipelines })))
const ReleasePipelineDetail = lazy(() => import('./pages/ReleasePipelineDetail').then(m => ({ default: m.ReleasePipelineDetail })))
const DeliveryOverview = lazy(() => import('./pages/DeliveryOverview').then(m => ({ default: m.DeliveryOverview })))
const ReleasePromotions = lazy(() => import('./pages/ReleasePromotions').then(m => ({ default: m.ReleasePromotions })))
const PromotionWizard = lazy(() => import('./delivery/PromotionWizard').then(m => ({ default: m.PromotionWizard })))
const ReleaseArtifacts = lazy(() => import('./pages/ReleaseArtifacts').then(m => ({ default: m.ReleaseArtifacts })))
const ArtifactDetail = lazy(() => import('./delivery/ArtifactDetail').then(m => ({ default: m.ArtifactDetail })))
const DeliveryPolicyEditor = lazy(() => import('./delivery/DeliveryPolicyEditor').then(m => ({ default: m.DeliveryPolicyEditor })))
const VersionComparePage = lazy(() => import('./pages/VersionCompare').then(m => ({ default: m.VersionComparePage })))
const Workbench = lazy(() => import('./pages/Workbench').then(m => ({ default: m.Workbench })))
const SsoProviders = lazy(() => import('./pages/SsoProviders').then(m => ({ default: m.SsoProviders })))
const SystemSettings = lazy(() => import('./pages/SystemSettings').then(m => ({ default: m.SystemSettings })))
const Policies = lazy(() => import('./pages/Policies').then(m => ({ default: m.Policies })))
const PolicyEditor = lazy(() => import('./pages/PolicyEditor').then(m => ({ default: m.PolicyEditor })))
const AlertCenter = lazy(() => import('./pages/AlertCenter').then(m => ({ default: m.AlertCenter })))
const AlertRules = lazy(() => import('./pages/AlertRules').then(m => ({ default: m.AlertRules })))
const AccessLogs = lazy(() => import('./pages/AccessLogs').then(m => ({ default: m.AccessLogs })))
const Traces = lazy(() => import('./pages/Traces').then(m => ({ default: m.Traces })))
const MetricsOverview = lazy(() => import('./pages/MetricsOverview').then(m => ({ default: m.MetricsOverview })))
const ApiMetrics = lazy(() => import('./pages/ApiMetrics').then(m => ({ default: m.ApiMetrics })))
const Governance = lazy(() => import('./pages/Governance').then(m => ({ default: m.Governance })))
const ApiCatalog = lazy(() => import('./pages/ApiCatalog').then(m => ({ default: m.ApiCatalog })))
const ApiDetailPage = lazy(() => import('./pages/ApiDetail').then(m => ({ default: m.ApiDetailPage })))
const ApiWizard = lazy(() => import('./pages/ApiWizard').then(m => ({ default: m.ApiWizard })))
const Routes = lazy(() => import('./pages/Routes').then(m => ({ default: m.Routes })))
const Clusters = lazy(() => import('./pages/Clusters').then(m => ({ default: m.Clusters })))
const Applications = lazy(() => import('./pages/Applications').then(m => ({ default: m.Applications })))
const OpenApiImport = lazy(() => import('./pages/OpenApiImport').then(m => ({ default: m.OpenApiImport })))
const Releases = lazy(() => import('./pages/Releases').then(m => ({ default: m.Releases })))
const Approvals = lazy(() => import('./pages/Approvals').then(m => ({ default: m.Approvals })))
const ReleaseDetail = lazy(() => import('./pages/ReleaseDetail').then(m => ({ default: m.ReleaseDetail })))
const Snapshots = lazy(() => import('./pages/Snapshots').then(m => ({ default: m.Snapshots })))
const GatewayNodes = lazy(() => import('./pages/GatewayNodes').then(m => ({ default: m.GatewayNodes })))
const GatewayNodeDetail = lazy(() => import('./pages/GatewayNodeDetail').then(m => ({ default: m.GatewayNodeDetail })))

class PageBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (this.state.failed) {
      return <div className="empty" role="alert">
        <p>页面加载失败，请检查网络或重新加载。</p>
        <button type="button" onClick={() => window.location.reload()}>重新加载页面</button>
      </div>
    }
    return <Suspense fallback={<div className="empty" role="status">正在加载页面…</div>}>
      {this.props.children}
    </Suspense>
  }
}

function Page({ path, search }: { path: string; search: string }) {
  const [, section, id, detail] = path.split('/')
  const kind = section || 'organizations'
  switch (kind) {
    case 'delivery':
      switch (id) {
        case 'pipeline-runs':
          return detail ? <ReleasePipelineRunDetail key={path + search} id={detail} search={search}/> : <ReleasePipelineRuns search={search}/>
        case 'pipeline-stages':
          return detail ? <ReleasePipelineStageDetail key={path + search} id={detail} search={search}/> : <Coverage/>
        case 'pipelines':
          return detail ? <ReleasePipelineDetail key={path + search} id={detail} search={search}/> : <ReleasePipelines/>
        case 'artifacts':
          return detail ? <ArtifactDetail key={detail} id={detail}/> : <ReleaseArtifacts/>
        case 'policy': return <DeliveryPolicyEditor key={path}/>
        case 'overview': return <DeliveryOverview/>
        case 'promotions':
          return detail ? <PromotionWizard key={detail} promotionId={detail} search={search}/> : <ReleasePromotions/>
        default: return <Coverage/>
      }
    case 'dashboard': return <Workbench/>
    case 'organizations': case 'projects': case 'environments': case 'users':
    case 'roles': case 'permissions': case 'scopes': case 'audit':
      return <Governance key={kind} kind={kind}/>
    case 'apis':
      if (!id) return <ApiCatalog/>
      switch (apiRoute(path).kind) {
        case 'compare': return <VersionComparePage id={id} search={search}/>
        case 'wizard': return <ApiWizard key={id + search} id={id} search={search}/>
        default: return <ApiDetailPage key={id} id={id}/>
      }
    case 'settings':
      if (id === 'system') return <SystemSettings search={search}/>
      if (id === 'sso') return <SsoProviders/>
      return <Coverage/>
    case 'policies': return id ? <PolicyEditor key={id + search} id={id} search={search}/> : <Policies/>
    case 'routes': return <Routes/>
    case 'clusters': return <Clusters key={id || kind} id={id}/>
    case 'applications': return <Applications key={id || kind} id={id}/>
    case 'imports': return <OpenApiImport/>
    case 'releases': return id ? <ReleaseDetail key={id} id={id} search={search}/> : <Releases/>
    case 'approvals': return <Approvals search={search}/>
    case 'snapshots': return <Snapshots/>
    case 'nodes': return id ? <GatewayNodeDetail key={id} id={id}/> : <GatewayNodes/>
    case 'observability':
      switch (id) {
        case 'alerts': return <AlertCenter search={search}/>
        case 'alert-rules': return <AlertRules search={search}/>
        case 'logs': return <AccessLogs search={search}/>
        case 'traces': return <Traces search={search}/>
        case 'metrics': return <MetricsOverview search={search}/>
        case 'apis': return detail ? <ApiMetrics key={detail} id={detail} search={search}/> : <Coverage/>
        default: return <Coverage/>
      }
    default: return <Coverage/>
  }
}

function App() {
  const s = useSession()
  const { path, search } = usePath()
  if (path === '/auth/sso/complete') return <SsoComplete/>
  if (s.loading) return <div className="empty">正在恢复会话…</div>
  if (!s.user) return <><Login/>{s.error && <p className="error">{s.error}</p>}</>
  if (passwordRoute(s.user, path) === '/auth/change-password') return <ChangePassword/>
  return <Shell key={settingsShellAuthorityKey(s.user, path)} path={path}>
    <PageBoundary key={path}>
      <Page path={path} search={search}/>
    </PageBoundary>
  </Shell>
}

const root = import.meta.hot?.data.root ?? createRoot(document.getElementById('root')!)
if (import.meta.hot) import.meta.hot.data.root = root
root.render(<SessionProvider><App/></SessionProvider>)
