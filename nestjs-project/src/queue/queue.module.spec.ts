import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import redisConfig from '../config/redis.config';
import { QueueModule } from './queue.module';

describe('QueueModule', () => {
  it('compiles with its configured imports', async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [redisConfig] }),
        QueueModule,
      ],
    }).compile();

    expect(module).toBeDefined();

    await module.close();
  }, 30000);
});
