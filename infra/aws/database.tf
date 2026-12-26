resource "aws_db_subnet_group" "main" {
  name       = "credit-desk"
  subnet_ids = aws_subnet.private[*].id
}

resource "aws_security_group" "database" {
  name        = "credit-desk-database"
  description = "MySQL, from the cluster only"
  vpc_id      = aws_vpc.main.id
}

resource "aws_vpc_security_group_ingress_rule" "database" {
  security_group_id            = aws_security_group.database.id
  referenced_security_group_id = aws_eks_cluster.main.vpc_config[0].cluster_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 3306
  to_port                      = 3306
}

resource "aws_db_parameter_group" "main" {
  name   = "credit-desk-mysql84"
  family = "mysql8.4"
  parameter {
    name  = "require_secure_transport"
    value = "1"
  }
}

resource "aws_db_instance" "main" {
  identifier     = "credit-desk"
  engine         = "mysql"
  engine_version = "8.4"
  instance_class = var.database_class
  db_name        = "credit_desk"

  username = "credit_admin"
  # RDS makes the password, keeps it in Secrets Manager and rotates it. It never appears in Terraform's state.
  manage_master_user_password = true

  allocated_storage     = 20
  max_allocated_storage = 100
  storage_type          = "gp3"
  storage_encrypted     = true

  # A standby in the second zone that takes over by itself. The API answers 503 while that happens.
  multi_az               = true
  db_subnet_group_name   = aws_db_subnet_group.main.name
  vpc_security_group_ids = [aws_security_group.database.id]
  parameter_group_name   = aws_db_parameter_group.main.name
  publicly_accessible    = false

  # Any second of the last 14 days can be restored.
  backup_retention_period   = 14
  deletion_protection       = true
  skip_final_snapshot       = false
  final_snapshot_identifier = "credit-desk-final"

  enabled_cloudwatch_logs_exports = ["error", "slowquery"]
}
