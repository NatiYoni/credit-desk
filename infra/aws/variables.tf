variable "region" {
  type    = string
  default = "eu-west-1"
}

variable "zones" {
  description = "Two availability zones, so that losing one leaves the other."
  type        = list(string)
  default     = ["eu-west-1a", "eu-west-1b"]
  validation {
    condition     = length(var.zones) >= 2
    error_message = "RDS and EKS need subnets in at least two zones."
  }
}

variable "vpc_cidr" {
  description = "The network policies in k8s/aws name this range too."
  type        = string
  default     = "10.20.0.0/16"
}

variable "admin_cidrs" {
  description = "Networks that may reach the Kubernetes API, such as the company VPN."
  type        = list(string)
  validation {
    condition     = !contains(var.admin_cidrs, "0.0.0.0/0")
    error_message = "The Kubernetes API must not be open to the whole internet."
  }
}

variable "admin_role_arn" {
  description = "The IAM role people use to administer the cluster."
  type        = string
}

variable "github_repository" {
  description = "The only repository that may push images, as owner/name."
  type        = string
  default     = "NatiYoni/credit-desk"
}

variable "kubernetes_version" {
  type    = string
  default = "1.34"
}

variable "database_class" {
  type    = string
  default = "db.t4g.medium"
}
