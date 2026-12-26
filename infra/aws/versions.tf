# Never applied. No AWS account was used for this project. `terraform test` plans it against a mocked provider,
# which checks the wiring and the rules in tests/, but not whether AWS would accept it.
terraform {
  required_version = ">= 1.11"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
  # Before a first apply, add an S3 backend with a lock, so two people can't change the same state at once.
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { Project = "credit-desk", ManagedBy = "terraform" }
  }
}
