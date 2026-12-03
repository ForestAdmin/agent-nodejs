import { ActivityLogsService } from '@forestadmin/forestadmin-client';

type FakeActivityLogsService = Partial<
  Record<'createActivityLog' | 'createMcpActivityLog' | 'updateActivityLogStatus', jest.Mock>
>;

export default function useActivityLogsService(service: FakeActivityLogsService): void {
  jest
    .spyOn(ActivityLogsService.prototype, 'createActivityLog')
    .mockImplementation(params => service.createActivityLog?.(params));
  jest
    .spyOn(ActivityLogsService.prototype, 'createMcpActivityLog')
    .mockImplementation(params => service.createMcpActivityLog?.(params));
  jest
    .spyOn(ActivityLogsService.prototype, 'updateActivityLogStatus')
    .mockImplementation(params => service.updateActivityLogStatus?.(params));
}
