output "database_endpoint" {
  description = "RDS_ENDPOINT in k8s/aws."
  value       = aws_db_instance.main.address
}

output "database_admin_secret_arn" {
  description = "RDS_MASTER_SECRET_ARN in k8s/aws."
  value       = aws_db_instance.main.master_user_secret[0].secret_arn
}

output "image_repository" {
  value = aws_ecr_repository.main.repository_url
}

output "github_role_arn" {
  value = aws_iam_role.github.arn
}
