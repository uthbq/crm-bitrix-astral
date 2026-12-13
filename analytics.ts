import type { Express } from 'express';
import { registerDatamartRoutes, startDatamartScheduler } from './datamart';
import { registerMartRoutes } from './analytics-marts';
import { registerEntityRoutes } from './analytics-entities';
import { registerAdminRoutes } from './analytics-admin';
import { registerPlans2027Routes } from './plans2027';

export function registerAnalyticsRoutes(app: Express): void {
  registerDatamartRoutes(app);
  startDatamartScheduler();
  registerMartRoutes(app);
  registerEntityRoutes(app);
  registerAdminRoutes(app);
  registerPlans2027Routes(app);
}