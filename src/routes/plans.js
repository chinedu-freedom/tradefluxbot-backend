import { Router } from 'express';
import { PrismaClient } from '@prisma/client';

import { authenticate } from '../middleware/auth.js';
import { logActivity } from '../lib/logger.js';

const router = Router();
const prisma = new PrismaClient();

// Get active plans
router.get('/', async (req, res) => {
  try {
    const plans = await prisma.plans.findMany({
      where: {
        status: true
      },
      orderBy: {
        created_at: 'asc'
      }
    });
    
    res.json({
      success: true,
      data: plans
    });
  } catch (error) {
    console.error('Error fetching plans:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch plans' });
  }
});

// Invest in a plan
router.post('/invest', authenticate, async (req, res) => {
  try {
    const { planId, amount, source } = req.body;
    const userId = req.user.id;

    if (!planId || !amount || !source) {
      return res.status(400).json({ success: false, error: 'Missing required fields' });
    }

    if (source !== 'main' && source !== 'gift') {
      return res.status(400).json({ success: false, error: 'Invalid balance source' });
    }

    const plan = await prisma.plans.findUnique({ where: { id: planId } });
    if (!plan || !plan.status) {
      return res.status(404).json({ success: false, error: 'Plan not found or inactive' });
    }

    const investAmount = Number(amount);
    if (isNaN(investAmount) || investAmount < Number(plan.min_investment) || investAmount > Number(plan.max_investment)) {
      return res.status(400).json({ success: false, error: `Investment must be between ${plan.min_investment} and ${plan.max_investment}` });
    }

    const user = await prisma.users.findUnique({ where: { id: userId } });
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const currentBalance = Number(user.balance);
    const currentWithdrawable = Number(user.withdrawable_balance || 0);
    const totalBalance = Math.round((currentBalance + currentWithdrawable) * 100) / 100;
    if (totalBalance < investAmount) {
      return res.status(400).json({ success: false, error: 'Insufficient Balance. Please fund your account and try again.' });
    }

    const dailyProfit = investAmount * (Number(plan.daily_income) / 100);
    const startDate = new Date();
    const endDate = new Date();
    endDate.setDate(startDate.getDate() + plan.duration);

    await prisma.$transaction(async (tx) => {
      // Deduct balance
      let updateData = {};
      
      if (currentBalance >= investAmount) {
        updateData = { balance: currentBalance - investAmount };
      } else {
        updateData = { 
          balance: 0,
          withdrawable_balance: Math.max(0, currentWithdrawable - (investAmount - currentBalance))
        };
      }

      await tx.users.update({
        where: { id: userId },
        data: updateData
      });

      // Create investment
      await tx.investments.create({
        data: {
          user_id: userId,
          plan_id: planId,
          amount: investAmount,
          daily_profit: dailyProfit,
          status: 'ACTIVE',
          start_date: startDate,
          end_date: endDate
        }
      });

      // Add transaction record
      const balanceBefore = currentBalance + currentWithdrawable;
      const balanceAfter = balanceBefore - investAmount;
      
      await tx.transactions.create({
        data: {
          user_id: userId,
          type: 'INVESTMENT',
          amount: investAmount,
          balance_before: balanceBefore,
          balance_after: balanceAfter,
          description: `Investment in ${plan.name}`
        }
      });
      
      // Referral commissions are now awarded on deposits, not plan investment
    });

    await logActivity(userId, 'package purchase', req, { planName: plan.name, amount: investAmount });

    res.json({ success: true, message: 'Mining Pool Successfully Activated 🎉' });
  } catch (error) {
    console.error('Investment error:', error);
    res.status(500).json({ success: false, error: 'Failed to process investment' });
  }
});

// Reinvest profit from a completed investment using withdrawable_balance
router.post('/reinvest', authenticate, async (req, res) => {
  try {
    const { investmentId } = req.body;
    const userId = req.user.id;

    if (!investmentId) {
      return res.status(400).json({ success: false, error: 'Missing investmentId' });
    }

    const investment = await prisma.investments.findUnique({
      where: { id: investmentId },
      include: { plan: true }
    });

    if (!investment || investment.user_id !== userId) {
      return res.status(404).json({ success: false, error: 'Investment not found' });
    }

    const statusUpper = String(investment.status || '').toUpperCase();
    if (statusUpper !== 'COMPLETED') {
      return res.status(400).json({ success: false, error: 'Only completed investments can be reinvested' });
    }

    const plan = investment.plan;
    if (!plan || !plan.status) {
      return res.status(404).json({ success: false, error: 'Plan not found or inactive' });
    }

    const reinvestAmount = Math.round((Number(investment.total_paid) || 0) * 100) / 100;
    if (reinvestAmount <= 0) {
      return res.status(400).json({ success: false, error: 'No profit available to reinvest from this plan' });
    }

    if (reinvestAmount < Number(plan.min_investment) || reinvestAmount > Number(plan.max_investment)) {
      return res.status(400).json({
        success: false,
        error: `Reinvest amount ($${reinvestAmount}) must be between $${plan.min_investment} and $${plan.max_investment}`
      });
    }

    const user = await prisma.users.findUnique({ where: { id: userId } });
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const currentWithdrawable = Number(user.withdrawable_balance || 0);
    if (currentWithdrawable < reinvestAmount) {
      return res.status(400).json({
        success: false,
        error: 'Insufficient withdrawable balance to reinvest this profit'
      });
    }

    const existingReinvest = await prisma.transactions.findFirst({
      where: {
        user_id: userId,
        type: 'REINVESTMENT',
        description: { contains: `[inv:${investment.id}]` }
      }
    });
    if (existingReinvest) {
      return res.status(400).json({ success: false, error: 'Profit from this investment has already been reinvested' });
    }

    const dailyProfit = reinvestAmount * (Number(plan.daily_income) / 100);
    const startDate = new Date();
    const endDate = new Date();
    endDate.setDate(startDate.getDate() + plan.duration);

    await prisma.$transaction(async (tx) => {
      const updatedWithdrawable = Math.round((currentWithdrawable - reinvestAmount) * 100) / 100;

      await tx.users.update({
        where: { id: userId },
        data: { withdrawable_balance: updatedWithdrawable }
      });

      await tx.investments.create({
        data: {
          user_id: userId,
          plan_id: plan.id,
          amount: reinvestAmount,
          daily_profit: dailyProfit,
          status: 'ACTIVE',
          start_date: startDate,
          end_date: endDate
        }
      });

      const balanceBefore = Number(user.balance || 0) + currentWithdrawable;
      const balanceAfter = Math.round((balanceBefore - reinvestAmount) * 100) / 100;

      await tx.transactions.create({
        data: {
          user_id: userId,
          type: 'REINVESTMENT',
          amount: reinvestAmount,
          balance_before: balanceBefore,
          balance_after: balanceAfter,
          description: `Reinvested profit from ${plan.name} [inv:${investment.id}]`
        }
      });
    });

    await logActivity(userId, 'profit reinvest', req, { planName: plan.name, amount: reinvestAmount, investmentId });

    res.json({ success: true, message: 'Profit Reinvested Successfully 🎉' });
  } catch (error) {
    console.error('Reinvest error:', error);
    res.status(500).json({ success: false, error: 'Failed to process reinvestment' });
  }
});

export default router;
