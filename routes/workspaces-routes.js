'use strict';

const express = require('express');

function createWorkspacesRouter(agent, protect) {
  const router = express.Router();

  router.get('/', async (_req, res) => {
    try {
      if (!agent.workspaces) {
        return res.json({
          success: true,
          activeWorkspaceId: 'default',
          workspaces: [{ id: 'default', name: process.env.CHANNEL_NAME || 'Primary Channel', isDefault: true, active: true }]
        });
      }
      const portfolio = await agent.workspaces.getPortfolioOverview();
      return res.json({
        success: true,
        activeWorkspaceId: portfolio.activeWorkspaceId,
        workspaces: portfolio.channels
      });
    } catch (error) {
      return res.status(error.status || 500).json({ success: false, error: error.message });
    }
  });

  router.get('/portfolio', async (_req, res) => {
    try {
      if (!agent.workspaces) {
        return res.status(503).json({ success: false, error: 'Multi-channel workspace manager is not initialized' });
      }
      const result = await agent.workspaces.getPortfolioOverview();
      return res.json({ success: true, result });
    } catch (error) {
      return res.status(error.status || 500).json({ success: false, error: error.message });
    }
  });

  router.post('/', protect, async (req, res) => {
    try {
      if (!agent.workspaces) {
        return res.status(503).json({ success: false, error: 'Multi-channel workspace manager is not initialized' });
      }
      const created = await agent.workspaces.createWorkspace(req.body || {});
      agent.sse?.broadcast('portfolio_updated', { action: 'workspace_created', workspaceId: created.id });
      return res.status(201).json({ success: true, result: created });
    } catch (error) {
      return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code });
    }
  });

  router.post('/:workspaceId/select', protect, async (req, res) => {
    try {
      if (!agent.workspaces) {
        return res.status(503).json({ success: false, error: 'Multi-channel workspace manager is not initialized' });
      }
      const selected = await agent.workspaces.setActiveWorkspace(req.params.workspaceId);
      agent.sse?.broadcast('portfolio_updated', { action: 'workspace_selected', workspaceId: selected.id });
      return res.json({ success: true, result: selected });
    } catch (error) {
      return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code });
    }
  });

  router.patch('/:workspaceId', protect, async (req, res) => {
    try {
      if (!agent.workspaces) {
        return res.status(503).json({ success: false, error: 'Multi-channel workspace manager is not initialized' });
      }
      const updated = await agent.workspaces.updateWorkspace(req.params.workspaceId, req.body || {});
      agent.sse?.broadcast('portfolio_updated', { action: 'workspace_updated', workspaceId: updated.id });
      return res.json({ success: true, result: updated });
    } catch (error) {
      return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code });
    }
  });

  router.put('/:workspaceId/credentials', protect, async (req, res) => {
    try {
      if (agent.demoMode) {
        return res.status(403).json({ success: false, error: 'Saving live credentials is disabled in interactive demo mode' });
      }
      if (!agent.workspaces) {
        return res.status(503).json({ success: false, error: 'Multi-channel workspace manager is not initialized' });
      }
      const summary = await agent.workspaces.saveWorkspaceCredentials(req.params.workspaceId, req.body || {});
      agent.sse?.broadcast('portfolio_updated', { action: 'workspace_credentials_updated', workspaceId: req.params.workspaceId });
      return res.json({ success: true, result: summary });
    } catch (error) {
      return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code });
    }
  });

  router.post('/:workspaceId/automation/:action', protect, async (req, res) => {
    try {
      if (agent.demoMode) {
        return res.status(403).json({ success: false, error: 'Automation controls are disabled in interactive demo mode' });
      }
      if (!agent.workspaces) {
        return res.status(503).json({ success: false, error: 'Multi-channel workspace manager is not initialized' });
      }
      const result = await agent.workspaces.setChannelAutomation(req.params.workspaceId, req.params.action);
      agent.sse?.broadcast('portfolio_updated', { action: 'workspace_automation_changed', workspaceId: result.id });
      return res.json({ success: true, result });
    } catch (error) {
      return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code });
    }
  });

  router.post('/:workspaceId/archive', protect, async (req, res) => {
    try {
      if (!agent.workspaces) {
        return res.status(503).json({ success: false, error: 'Multi-channel workspace manager is not initialized' });
      }
      const result = await agent.workspaces.archiveWorkspace(req.params.workspaceId);
      agent.sse?.broadcast('portfolio_updated', { action: 'workspace_archived', workspaceId: req.params.workspaceId });
      return res.json({ success: true, result });
    } catch (error) {
      return res.status(error.status || 400).json({ success: false, error: error.message, code: error.code });
    }
  });

  return router;
}

module.exports = { createWorkspacesRouter };
