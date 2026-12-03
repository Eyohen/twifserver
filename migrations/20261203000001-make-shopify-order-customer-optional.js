'use strict';

// Guest checkouts and counter sales with no phone number were being dropped
// because every Shopify order had to belong to a customer, so the order counts
// and revenue fell short. An order may now have no customer.
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query('ALTER TABLE "ShopifyOrders" ALTER COLUMN "customerId" DROP NOT NULL;');
  },
  async down() {
    // Not reversed: orders without a customer may exist by now.
  },
};
