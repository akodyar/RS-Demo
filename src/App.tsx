import React from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import { Layout } from './components/Layout';
import { useI18n } from './i18n/I18nProvider';
import { InfrastructureProvider } from './components/InfrastructureProvider';
import { AuthProvider } from './components/AuthProvider';
import { RequireAuth } from './components/RequireAuth';

import {RentalWorkspace,RentalPublicPage} from './pages/RentalWorkspace';

// Suspense Loader for On-Demand Workspaces
const WorkspaceLoader: React.FC = () => {
  const { language } = useI18n();
  const loadingText = language === 'ku'
    ? 'کردنەوەی شوێنی کار...'
    : language === 'ar'
    ? 'جاري تحميل مساحة العمل...'
    : 'Loading workspace...';

  return (
    <div data-testid="workspace-loader" className="min-h-screen bg-slate-950 flex flex-col items-center justify-center p-6 text-center">
      <div className="relative w-14 h-14 mb-4">
        <div className="absolute inset-0 rounded-full border-2 border-amber-500/20 animate-ping" />
        <div className="w-14 h-14 rounded-full border-3 border-t-amber-400 border-r-amber-500/40 border-b-transparent border-l-transparent animate-spin" />
      </div>
      <div className="flex items-center gap-2" dir={language === 'en' ? 'ltr' : 'rtl'}>
        <span className="text-amber-400 font-bold tracking-wider text-xs uppercase">HomeHub</span>
        <span className="text-slate-600 text-xs">•</span>
        <span className="text-slate-400 text-xs font-medium">{loadingText}</span>
      </div>
    </div>
  );
};

// Code-Split Workspaces & Pages (Dynamic Imports)
const AccountantWorkspacePage = React.lazy(() => import('./pages/AccountantWorkspace').then(m => ({ default: m.AccountantWorkspacePage })));
const VendorWorkspacePage = React.lazy(() => import('./pages/VendorWorkspace').then(m => ({ default: m.VendorWorkspacePage })));
const AdminTrustWorkspacePage = React.lazy(() => import('./pages/AdminTrustWorkspace').then(m => ({ default: m.AdminTrustWorkspacePage })));
const CompanyWorkspacePage = React.lazy(() => import('./pages/CompanyWorkspace').then(m => ({ default: m.CompanyWorkspacePage })));
const CompanyCRMWorkspacePage = React.lazy(() => import('./pages/CompanyCRMWorkspace').then(m => ({ default: m.CompanyCRMWorkspacePage })));
const PropertyPassportPage = React.lazy(() => import('./pages/PropertyPassport').then(m => ({ default: m.PropertyPassportPage })));
const PlatformAdminWorkspacePage = React.lazy(() => import('./pages/PlatformAdminWorkspace').then(m => ({ default: m.PlatformAdminWorkspacePage })));
const IntegrationsAdminWorkspacePage = React.lazy(() => import('./pages/IntegrationsAdminWorkspace').then(m => ({ default: m.IntegrationsAdminWorkspacePage })));
const CompanyIntelligenceWorkspacePage = React.lazy(() => import('./pages/CompanyIntelligenceWorkspace').then(m => ({ default: m.CompanyIntelligenceWorkspacePage })));
const PortfolioWorkspacePage = React.lazy(() => import('./pages/PortfolioWorkspacePage').then(m => ({ default: m.PortfolioWorkspacePage })));
const MaintenanceWorkspacePage = React.lazy(() => import('./pages/MaintenanceWorkspacePage').then(m => ({ default: m.MaintenanceWorkspacePage })));

const TenantOnboardingPage = React.lazy(() => import('./pages/TenantOnboarding').then(m => ({ default: m.TenantOnboardingPage })));
const CompanyOnboardingPage = React.lazy(() => import('./pages/CompanyOnboarding').then(m => ({ default: m.CompanyOnboardingPage })));
const TenantMaintenanceRequest = React.lazy(() => import('./pages/TenantMaintenanceRequest').then(m => ({ default: m.TenantMaintenanceRequest })));
const OnboardingWorkflow = React.lazy(() => import('./components/onboarding/OnboardingWorkflow').then(m => ({ default: m.OnboardingWorkflow })));
const PromptsPage = React.lazy(() => import('./pages/PromptsPage').then(m => ({ default: m.PromptsPage })));
const AdminLoginPage = React.lazy(() => import('./pages/AdminLoginPage').then(m => ({ default: m.AdminLoginPage })));
const CompanyProfilePage = React.lazy(() => import('./pages/CompanyProfilePage').then(m => ({ default: m.CompanyProfilePage })));

export default function App() {
  return (
    <InfrastructureProvider>
      <AuthProvider>
        <React.Suspense fallback={<WorkspaceLoader />}>
          <Routes>
            <Route path="/properties/add" element={<Navigate to="/dashboard" replace />} />

            {/* Main Home Page & Discovery Marketplace (Open to all with Layout) */}
            <Route path="/" element={<RentalPublicPage />} />
            <Route path="rentals" element={<RentalPublicPage />} />
            <Route element={<Layout />}>
              <Route path="rent-management" element={<Navigate to="/rentals" replace />} />
              <Route path="services" element={<Navigate to="/rentals" replace />} />
              <Route path="marketplace" element={<Navigate to="/rentals" replace />} />
              <Route path="rent" element={<Navigate to="/rentals" replace />} />
              <Route path="sale" element={<Navigate to="/rentals" replace />} />
              <Route path="search" element={<Navigate to="/rentals" replace />} />
              <Route path="explore" element={<Navigate to="/rentals" replace />} />
              <Route path="properties" element={<Navigate to="/dashboard" replace />} />
              <Route path="properties/:id" element={<Navigate to="/dashboard" replace />} />
              <Route path="properties/:id/command-center" element={<Navigate to="/dashboard" replace />} />
              <Route path="properties/:id/manage" element={<Navigate to="/dashboard" replace />} />
              <Route path="rentals/:id" element={<Navigate to="/rentals" replace />} />
            </Route>

            <Route path="/dashboard" element={<RequireAuth><RentalWorkspace /></RequireAuth>} />
            <Route path="/admin/administration" element={<RequireAuth><PlatformAdminWorkspacePage /></RequireAuth>} />
            {/* Onboarding & Authentication Flows */}
            <Route path="/welcome" element={<OnboardingWorkflow initialStep="welcome" />} />
            <Route path="/onboarding" element={<OnboardingWorkflow initialStep="welcome" />} />
            <Route path="/login" element={<OnboardingWorkflow initialStep="login" />} />
            <Route path="/loging" element={<Navigate to="/login" replace />} />
            <Route path="/signin" element={<Navigate to="/login" replace />} />
            <Route path="/auth" element={<Navigate to="/login" replace />} />
            <Route path="/register" element={<Navigate to="/onboarding/purpose" replace />} />
            <Route path="/signup" element={<Navigate to="/onboarding/purpose" replace />} />
            <Route path="/onboarding/capabilities" element={<Navigate to="/onboarding/purpose" replace />} />
            <Route path="/onboarding/purpose" element={<OnboardingWorkflow initialStep="purpose" />} />
            <Route path="/onboarding/signup" element={<OnboardingWorkflow initialStep="signup" />} />
            <Route path="/onboarding/verification" element={<OnboardingWorkflow initialStep="verification" />} />
            <Route path="/onboarding/verify" element={<OnboardingWorkflow initialStep="verification" />} />
            <Route path="/onboarding/role" element={<OnboardingWorkflow initialStep="role_confirm" />} />
            <Route path="/onboarding/profile" element={<OnboardingWorkflow initialStep="profile_setup" />} />
            <Route path="/onboarding/review" element={<OnboardingWorkflow initialStep="profile_review" />} />
            <Route path="/onboarding/success" element={<OnboardingWorkflow initialStep="success" />} />
            <Route path="/prompts" element={<PromptsPage />} />
            <Route path="/company/:id" element={<CompanyProfilePage />} />
            <Route path="/admin" element={<AdminLoginPage />} />
            <Route path="/admin/login" element={<AdminLoginPage />} />
            <Route path="/admin/dashboard" element={<RequireAuth><RentalWorkspace /></RequireAuth>} />
            <Route path="/admin/control-center" element={<RequireAuth><RentalWorkspace /></RequireAuth>} />
            <Route path="/buyer" element={<Navigate to="/rentals" replace />} />
            <Route path="/buyer/*" element={<Navigate to="/rentals" replace />} />
            <Route path="/workspace/buyer" element={<Navigate to="/rentals" replace />} />
            <Route path="/tenant" element={<RequireAuth><RentalWorkspace /></RequireAuth>} />
            <Route path="/tenant/*" element={<RequireAuth><RentalWorkspace /></RequireAuth>} />
            <Route path="/owner" element={<RequireAuth><RentalWorkspace /></RequireAuth>} />
            <Route path="/owner/*" element={<RequireAuth><RentalWorkspace /></RequireAuth>} />
            <Route path="/agent" element={<RequireAuth><RentalWorkspace /></RequireAuth>} />
            <Route path="/agent/*" element={<RequireAuth><RentalWorkspace /></RequireAuth>} />
            <Route path="/company" element={<RequireAuth><CompanyWorkspacePage /></RequireAuth>} />
            <Route path="/company/members" element={<RequireAuth><CompanyWorkspacePage /></RequireAuth>} />
            <Route path="/company/crm" element={<RequireAuth><CompanyCRMWorkspacePage /></RequireAuth>} />
            <Route path="/workspace/company/crm" element={<RequireAuth><CompanyCRMWorkspacePage /></RequireAuth>} />
            <Route path="/company/intelligence" element={<RequireAuth><CompanyIntelligenceWorkspacePage /></RequireAuth>} />
            <Route path="/accountant" element={<RequireAuth><AccountantWorkspacePage /></RequireAuth>} />
            <Route path="/workspace/accountant" element={<RequireAuth><AccountantWorkspacePage /></RequireAuth>} />
            <Route path="/admin/finances" element={<RequireAuth><AccountantWorkspacePage /></RequireAuth>} />
            <Route path="/admin/fees" element={<RequireAuth><RentalWorkspace /></RequireAuth>} />
            <Route path="/admin/operating-models" element={<RequireAuth><RentalWorkspace /></RequireAuth>} />
            <Route path="/admin/pricing-tiers" element={<RequireAuth><RentalWorkspace /></RequireAuth>} />
            <Route path="/vendor" element={<RequireAuth><VendorWorkspacePage /></RequireAuth>} />
            <Route path="/vendor/*" element={<RequireAuth><VendorWorkspacePage /></RequireAuth>} />
            {/* Authenticated Application & Role Workspaces */}
            <Route element={<RequireAuth><Layout /></RequireAuth>}>

              <Route path="onboarding/tenant" element={<TenantOnboardingPage />} />
              <Route path="onboarding/company" element={<CompanyOnboardingPage />} />
              <Route path="tenant/maintenance/new" element={<TenantMaintenanceRequest />} />
              <Route path="tenant/maintenance-request" element={<TenantMaintenanceRequest />} />
              <Route path="tenant/maintenance" element={<TenantMaintenanceRequest />} />
              
              <Route path="workspace/owner" element={<Navigate to="/dashboard" replace />} />
              <Route path="workspace/company" element={<Navigate to="/company" replace />} />
              <Route path="workspace/company/crm" element={<CompanyCRMWorkspacePage />} />
              <Route path="workspace/company/intelligence" element={<CompanyIntelligenceWorkspacePage />} />
              <Route path="workspace/passport" element={<PropertyPassportPage />} />
              <Route path="workspace/tenant" element={<Navigate to="/dashboard" replace />} />
              <Route path="workspace/buyer" element={<Navigate to="/rentals" replace />} />
              <Route path="workspace/agent" element={<Navigate to="/dashboard" replace />} />
              <Route path="workspace/broker" element={<Navigate to="/workspace/agent" replace />} />
              <Route path="workspace/accountant" element={<AccountantWorkspacePage />} />
              <Route path="workspace/vendor" element={<VendorWorkspacePage />} />
              <Route path="workspace/maintenance" element={<MaintenanceWorkspacePage />} />
              <Route path="workspace/portfolio" element={<PortfolioWorkspacePage />} />
              <Route path="workspace/autopilot" element={<Navigate to="/" replace />} />
              <Route path="workspace/admin" element={<AdminTrustWorkspacePage />} />
              <Route path="workspace/platform-admin" element={<Navigate to="/dashboard" replace />} />
              <Route path="workspace/integrations" element={<IntegrationsAdminWorkspacePage />} />
            </Route>
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </React.Suspense>
      </AuthProvider>
    </InfrastructureProvider>
  );
}
