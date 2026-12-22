import { Factory } from 'fishery';

import AuthorizationService from '../../../src/services/authorization/authorization';
import RelationScopes from '../../../src/utils/relation-scopes';
import forestAdminClientFactory from '../forest-admin-client';

export class AuthorizationsFactory extends Factory<AuthorizationService> {
  mockAllMethods() {
    return this.afterBuild(Authorizations => {
      Authorizations.assertCanBrowse = jest.fn();
      Authorizations.assertCanRead = jest.fn();
      Authorizations.assertCanAdd = jest.fn();
      Authorizations.assertCanEdit = jest.fn();
      Authorizations.assertCanDelete = jest.fn();
      Authorizations.assertCanExport = jest.fn();
      Authorizations.getScope = jest.fn();
      Authorizations.getScopeForRelatedRecords = jest.fn();
      Authorizations.getRelationScopes = jest.fn().mockResolvedValue(new RelationScopes());
      Authorizations.assertCanExecuteChart = jest.fn();
      Authorizations.assertCanExecuteLiveQuerySegment = jest.fn();
      Authorizations.invalidateScopeCache = jest.fn();
      Authorizations.canRead = jest.fn().mockResolvedValue(true);
      Authorizations.assertCanReadQueryFields = jest.fn();
      Authorizations.getHistoryScopes = jest.fn().mockResolvedValue(new RelationScopes());
      Authorizations.assertCanReadUsages = jest.fn();
      Authorizations.redactProjection = jest
        .fn()
        .mockImplementation(async (context, collection, requested) => requested.projection);
    });
  }
}

const authorizationServiceFactory = AuthorizationsFactory.define(
  () => new AuthorizationService(forestAdminClientFactory.build()),
);

export default authorizationServiceFactory;
