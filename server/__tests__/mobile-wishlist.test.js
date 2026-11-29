'use strict';

const mockLean = jest.fn();
const mockSort = jest.fn();
const mockLimit = jest.fn();
const mockFindOneLean = jest.fn();
const mockUpdateOne = jest.fn();
const mockCountDocuments = jest.fn();
const mockWishlist = {
  findOne: jest.fn(() => ({ lean: mockFindOneLean })),
  updateOne: mockUpdateOne,
  find: jest.fn(() => ({ sort: mockSort, limit: mockLimit, lean: mockLean })),
  countDocuments: mockCountDocuments,
};

jest.mock('../utils/tenant-model', () => ({
  tenantModel: jest.fn(() => mockWishlist),
  tenantContext: jest.fn(() => ({ schoolId: 'sch_demo' })),
}));
jest.mock('../utils/push', () => ({}));
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req, res, next) => {
    req.jwtUser = { userId: 'usr_admin', schoolId: 'sch_demo', email: 'admin@demo.msingi.io', role: 'admin' };
    next();
  },
}));
jest.mock('../middleware/rbac', () => ({ rbac: () => (req, res, next) => next() }));

const express = require('express');
const request = require('supertest');
const router = require('../routes/mobile');

const app = express();
app.use(express.json());
app.use('/api/mobile', router);

beforeEach(() => {
  jest.clearAllMocks();
  mockSort.mockReturnValue({ limit: mockLimit });
  mockLimit.mockReturnValue({ lean: mockLean });
  mockFindOneLean.mockResolvedValue(null);
  mockUpdateOne.mockResolvedValue({ upsertedCount: 1 });
  mockLean.mockResolvedValue([]);
  mockCountDocuments.mockResolvedValue(0);
});

describe('mobile app Android trial wishlist', () => {
  test('rejects an invalid email', async () => {
    const res = await request(app).post('/api/mobile/wishlist').send({ email: 'not-an-email' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_EMAIL');
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  test('stores a normalized email for the signed-in school', async () => {
    const res = await request(app).post('/api/mobile/wishlist').send({ email: '  Parent@Gmail.com ' });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ email: 'parent@gmail.com', status: 'waiting', duplicate: false });
    expect(mockUpdateOne).toHaveBeenCalledWith(
      { schoolId: 'sch_demo', email: 'parent@gmail.com' },
      expect.objectContaining({
        $set: expect.objectContaining({
          status: 'waiting',
          source: 'web_dashboard',
          requestedByUserId: 'usr_admin',
        }),
      }),
      { upsert: true },
    );
  });

  test('reports an existing request without duplicating it', async () => {
    mockFindOneLean.mockResolvedValue({ email: 'parent@gmail.com' });
    const res = await request(app).post('/api/mobile/wishlist').send({ email: 'parent@gmail.com' });
    expect(res.status).toBe(200);
    expect(res.body.data.duplicate).toBe(true);
  });

  test('returns school-scoped requests for an admin', async () => {
    mockLean.mockResolvedValue([{ id: 'wish_1', email: 'parent@gmail.com', status: 'waiting' }]);
    mockCountDocuments.mockResolvedValue(1);
    const res = await request(app).get('/api/mobile/wishlist?limit=20');
    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(1);
    expect(res.body.data.items[0].email).toBe('parent@gmail.com');
    expect(mockWishlist.find).toHaveBeenCalledWith({ schoolId: 'sch_demo' });
  });
});
