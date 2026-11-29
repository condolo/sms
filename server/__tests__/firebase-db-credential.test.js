'use strict';

const mockFindOneLean = jest.fn();
const mockDeleteApp = jest.fn();
const mockInitializeApp = jest.fn(() => ({ name: 'firebase-test' }));

jest.mock('../utils/model', () => ({
  _model: jest.fn(() => ({ findOne: () => ({ select: () => ({ lean: mockFindOneLean }) }) })),
}));
jest.mock('../utils/platformSecrets', () => ({
  decrypt: jest.fn(() => JSON.stringify({
    type: 'service_account',
    project_id: 'msingi-app',
    client_email: 'firebase-adminsdk@msingi-app.iam.gserviceaccount.com',
    private_key: 'test-key',
  })),
}));
jest.mock('firebase-admin', () => ({
  apps: [],
  initializeApp: mockInitializeApp,
  cert: jest.fn(() => ({ credential: true })),
  deleteApp: mockDeleteApp,
}));

const serviceAccount = {
  type: 'service_account',
  project_id: 'msingi-app',
  client_email: 'firebase-adminsdk@msingi-app.iam.gserviceaccount.com',
  private_key: 'test-key',
};

describe('Firebase credential resolution', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    delete process.env.FIREBASE_SERVICE_ACCOUNT;
    delete process.env.FIREBASE_SERVICE_ACCOUNT_BASE64;
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    mockFindOneLean.mockResolvedValue({ firebaseServiceAccountEnc: 'encrypted-value' });
    mockDeleteApp.mockResolvedValue(undefined);
  });

  test('loads the service account from encrypted Platform Settings', async () => {
    const firebase = require('../utils/firebase');
    await expect(firebase.isFirebaseConfigured()).resolves.toBe(true);
    const app = await firebase.getFirebaseAdmin();
    expect(app).toEqual({ name: 'firebase-test' });
    expect(mockInitializeApp).toHaveBeenCalledTimes(1);
  });

  test('returns null when neither env nor Platform Settings has a credential', async () => {
    mockFindOneLean.mockResolvedValue(null);
    const firebase = require('../utils/firebase');
    await expect(firebase.isFirebaseConfigured()).resolves.toBe(false);
    await expect(firebase.getFirebaseAdmin()).resolves.toBeNull();
  });

  test('environment credentials take precedence over the database', async () => {
    process.env.FIREBASE_SERVICE_ACCOUNT = JSON.stringify(serviceAccount);
    const firebase = require('../utils/firebase');
    await expect(firebase.getFirebaseAdmin()).resolves.toEqual({ name: 'firebase-test' });
    expect(mockFindOneLean).not.toHaveBeenCalled();
  });

  test('reset clears the cached app after Platform Settings changes', async () => {
    const firebase = require('../utils/firebase');
    await firebase.getFirebaseAdmin();
    await firebase.resetFirebaseAdmin();
    expect(mockDeleteApp).toHaveBeenCalledWith({ name: 'firebase-test' });
  });
});
