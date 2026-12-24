import {
  Controller,
  Get,
  Query,
  Req,
  HttpCode,
  HttpStatus,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { CatalogService } from './catalog.service';
import { ProductSearchService } from '../rag/product-search.service';
import {
  ProductResponseDto,
  PriceResponseDto,
  StorefrontResponseDto,
} from '../common/dto/catalog.dto';
import { OptionalServiceGuard } from './optional-service.guard';
import { Access, Public } from '../common/access-policy';

@ApiTags('Catalog')
@Controller('v1/products')
@UseGuards(OptionalServiceGuard)
export class CatalogController {
  constructor(
    private readonly catalogService: CatalogService,
    private readonly productSearchService: ProductSearchService,
  ) {}

  @Get('search')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Semantic product search (falls back to substring match)' })
  @Access(Public())
  async search(
    @Req() req: any,
    @Query('q') q?: string,
    @Query('limit') limit?: string,
    @Query('serviceId') serviceId?: string,
  ) {
    if (!q || q.trim().length < 2) {
      throw new BadRequestException('Query parameter q (min 2 chars) is required');
    }
    const effectiveServiceId = req.user?.serviceId || serviceId;
    return this.productSearchService.semanticSearchProducts(q.trim(), {
      limit: limit ? parseInt(limit, 10) : undefined,
      serviceId: effectiveServiceId,
    });
  }

  @Get('storefront')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Public storefront: active services with their listed products and prices',
  })
  @ApiResponse({ status: 200, type: StorefrontResponseDto })
  @Access(Public())
  async getStorefront(): Promise<StorefrontResponseDto> {
    return this.catalogService.getStorefront();
  }

  @Get()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get active products (filtered by service if x-api-key provided)' })
  @ApiResponse({ status: 200, type: [ProductResponseDto] })
  @Access(Public())
  async getProducts(
    @Req() req: any,
    @Query('serviceId') serviceId?: string,
  ): Promise<ProductResponseDto[]> {
    const effectiveServiceId = req.user?.serviceId || serviceId;
    return this.catalogService.getProducts(effectiveServiceId);
  }

  @Get('prices')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get prices, optionally filtered by product code' })
  @ApiResponse({ status: 200, type: [PriceResponseDto] })
  @Access(Public())
  async getPrices(
    @Req() req: any,
    @Query('product_code') productCode?: string,
    @Query('serviceId') serviceId?: string,
  ): Promise<PriceResponseDto[]> {
    const effectiveServiceId = req.user?.serviceId || serviceId;
    return this.catalogService.getPrices(productCode, effectiveServiceId);
  }
}
