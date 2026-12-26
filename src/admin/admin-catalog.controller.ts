import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { CreatePriceDto, UpdatePriceDto } from './dto/price.dto';
import { CreateServiceDto, UpdateServiceDto } from './dto/service.dto';
import { CreateProductDto, UpdateProductDto } from './dto/product.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { AdminCatalogService } from './services/admin-catalog.service';
import { Access, Operator } from '../common/access-policy';

/** The catalogue an operator keeps: services and their keys, products, prices. */
@ApiTags('Admin')
@Controller('v1/admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Access(Operator())
@Roles('admin')
export class AdminCatalogController {
  constructor(private readonly catalogService: AdminCatalogService) {}

  // ─── Services ──────────────────────────────────────────────

  @Get('services')
  @ApiOperation({ summary: 'List all services' })
  async getServices() {
    return this.catalogService.getServices();
  }

  @Post('services')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a service' })
  async createService(@Body() body: CreateServiceDto) {
    return this.catalogService.createService(body);
  }

  @Put('services/:id')
  @ApiOperation({ summary: 'Update a service' })
  async updateService(@Param('id') id: string, @Body() body: UpdateServiceDto) {
    return this.catalogService.updateService(id, body);
  }

  @Get('services/:id/reveal-key')
  @ApiOperation({ summary: 'Get full (unmasked) API key for a service' })
  async revealServiceApiKey(@Param('id') id: string) {
    return this.catalogService.revealServiceApiKey(id);
  }

  @Post('services/:id/regenerate-key')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Regenerate API key for a service' })
  async regenerateServiceApiKey(@Param('id') id: string) {
    return this.catalogService.regenerateServiceApiKey(id);
  }

  @Delete('services/:id')
  @ApiOperation({ summary: 'Delete a service' })
  async deleteService(@Param('id') id: string) {
    return this.catalogService.deleteService(id);
  }

  // ─── Products ──────────────────────────────────────────────

  @Get('products')
  @ApiOperation({ summary: 'List all products' })
  async getProducts(@Query('serviceId') serviceId?: string) {
    return this.catalogService.getProducts(serviceId);
  }

  @Post('products')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a product' })
  async createProduct(@Body() body: CreateProductDto) {
    return this.catalogService.createProduct(body);
  }

  @Put('products/:id')
  @ApiOperation({ summary: 'Update a product' })
  async updateProduct(@Param('id') id: string, @Body() body: UpdateProductDto) {
    return this.catalogService.updateProduct(id, body);
  }

  @Delete('products/:id')
  @ApiOperation({ summary: 'Delete a product' })
  async deleteProduct(@Param('id') id: string) {
    return this.catalogService.deleteProduct(id);
  }

  // ─── Prices ────────────────────────────────────────────────

  @Get('prices')
  @ApiOperation({ summary: 'List all prices' })
  async getPrices(@Query('productId') productId?: string) {
    return this.catalogService.getPrices(productId);
  }

  @Post('prices')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a price' })
  async createPrice(@Body() body: CreatePriceDto) {
    return this.catalogService.createPrice(body);
  }

  @Put('prices/:id')
  @ApiOperation({ summary: 'Update a price' })
  async updatePrice(@Param('id') id: string, @Body() body: UpdatePriceDto) {
    return this.catalogService.updatePrice(id, body);
  }

  @Delete('prices/:id')
  @ApiOperation({ summary: 'Delete a price' })
  async deletePrice(@Param('id') id: string) {
    return this.catalogService.deletePrice(id);
  }
}
